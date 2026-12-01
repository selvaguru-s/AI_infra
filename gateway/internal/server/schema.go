package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/trace"
)

// The output JSON schema of a project (Phase 4, G13b). When a project has one, a NON-STREAMED /v1/chat/completions answer must be JSON that matches it.
//
//	first answer matches            -> delivered as it is
//	first answer does not match     -> the model is asked ONCE more, with the wrong answer and the problem in the conversation; both calls are paid
//	second answer matches           -> delivered
//	second answer does not match    -> 502 invalid_output_schema; nothing is delivered or cached, both calls are still billed
//
// Money: the retry is a second paid call inside one request, so the request reserves for TWO calls up front (the price of a cascade pair) and the first
// call's cost is carried exactly like a rejected cascade step (limitState.carry), so the budget, the credit charge, the log row and x-gateway-cost-usd all
// count both calls.
//
// What it does not cover: streamed answers (they leave before they can be judged), /v1/messages and /v1/responses, a request that has a cascade (the cheap
// answer is checked once and refused if wrong, with no retry), tool-call answers (nothing to check), and a cached answer served later after the schema changed.

const codeInvalidSchema = "invalid_output_schema"

// schemaFor returns the compiled schema of the key's project, or nil: none set, or one the gateway cannot compile (the database refuses those, so this only
// happens after a version mismatch; the request then goes through unchecked rather than failing).
func schemaFor(key *keystore.KeyInfo) *guard.Schema {
	if key == nil || key.Security == nil || len(key.Security.Schema) == 0 {
		return nil
	}
	sc, err := guard.CompileSchema(key.Security.Schema)
	if err != nil {
		slog.Warn("the output schema of a project could not be compiled; answers are not checked", "org_id", key.OrgID, "err", err)
		return nil
	}
	return sc
}

// schemaProblem checks an answer body (OpenAI chat format). checked is false when there is nothing to judge (a tool-call answer).
func schemaProblem(sc *guard.Schema, body []byte) (problem string, checked bool) {
	if len(guard.OutputSegments(guard.APIChat, false, body, guard.ProfileToolCalls)) > 0 {
		return "", false
	}
	return sc.CheckAnswer(guard.AnswerText(guard.APIChat, false, body)), true
}

// doubleReservation is the reservation for a request that may call the model twice: one synthetic attempt priced at twice the dearest route (the cascade does the
// same for its pair, see cascadeRun.reserveCands).
func doubleReservation(cands []routeAttempt) []routeAttempt {
	in, out := maxPrices(cands)
	synth := routeAttempt{source: providers.SourcePlatform}
	synth.route.InputPrice, synth.route.OutputPrice = 2*in, 2*out
	return []routeAttempt{synth}
}

// carryCall adds a call whose answer was thrown away to what this request has consumed (as tryCheap does for a rejected cheap answer).
func carryCall(r *http.Request, won routeAttempt, u chat.Usage) {
	st := limitsOf(r)
	if st == nil {
		return
	}
	cost := providers.Cost(won.route, u)
	micro := microsOf(cost)
	st.carry.spend += micro
	if st.credit != nil {
		st.carry.billed += st.credit.pricing.Billed(micro, won.source == providers.SourceBYOK)
	}
	st.carry.prompt += u.PromptTokens
	st.carry.completion += u.CompletionTokens
	st.carry.costUSD += cost
}

// retryRequest is the original request plus the wrong answer and what was wrong with it.
func retryRequest(req *chat.ChatRequest, firstBody []byte, problem string) *chat.ChatRequest {
	var msgs []json.RawMessage
	_ = json.Unmarshal(req.Raw["messages"], &msgs)
	add := func(role, content string) {
		b, _ := json.Marshal(map[string]string{"role": role, "content": content})
		msgs = append(msgs, b)
	}
	if first := guard.AnswerText(guard.APIChat, false, firstBody); first != "" {
		add("assistant", first)
	}
	add("user", "Your last reply did not match the JSON format that is required ("+problem+"). Reply again with only the corrected JSON, and no other text.")
	raw := make(map[string]json.RawMessage, len(req.Raw))
	for k, v := range req.Raw {
		raw[k] = v
	}
	raw["messages"], _ = json.Marshal(msgs)
	return &chat.ChatRequest{Raw: raw, Model: req.Model}
}

// schemaRetry validates the first answer and, if it does not match, asks once more. ok=false means the response has been written (the retry failed on every route).
// Otherwise it returns the answer to deliver, which may still not match: guardOutput judges the final one and refuses it.
func (d Deps) schemaRetry(w http.ResponseWriter, r *http.Request, sc *guard.Schema, req *chat.ChatRequest, model *catalog.Model, cands []routeAttempt,
	res *providers.ChatResult, won routeAttempt, t *tracker) (*providers.ChatResult, routeAttempt, *tracker, bool) {
	problem, checked := schemaProblem(sc, res.Body)
	if !checked || problem == "" {
		return res, won, t, true
	}
	tr := trace.From(r.Context())
	tr.Event("guardrails.schema", "retry", "problem", problem)
	if rec := recOf(r); rec != nil {
		rec.Verdicts = append(rec.Verdicts, reqlog.Verdict{Guardrail: guard.OutputSchema, Source: guard.SourceRules, Label: "retried", Action: guard.Flag, Stage: guard.Out, Count: 1, Score: 1})
		rec.GuardrailFlags = guard.Flags(rec.Verdicts)
	}
	carryCall(r, won, res.Usage) // the first answer is thrown away, and paid for
	retry := retryRequest(req, res.Body, problem)
	var res2 *providers.ChatResult
	t2, won2, ok := d.exec(r, cands, func(ctx context.Context, a routeAttempt) error {
		var err error
		res2, err = a.prov.Chat(ctx, providers.ChatCall{Req: retry, Route: a.route, Cred: a.cred,
			RequestID: gwctx.RequestID(r.Context()), MaxOutputTokens: maxOutput(servedModel(model, a))})
		return err
	})
	if !ok {
		if rec, st := recOf(r), limitsOf(r); rec != nil && st != nil { // the first answer was paid for even though the request failed
			rec.PromptTokens, rec.CompletionTokens, rec.CostUSD = st.carry.prompt, st.carry.completion, st.carry.costUSD
		}
		d.fail(w, r, model, t2)
		return nil, routeAttempt{}, nil, false
	}
	return res2, won2, t2, true
}
