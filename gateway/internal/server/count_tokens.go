package server

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func canCount(p providers.Provider) bool { _, ok := p.(providers.TokenCounter); return ok }

// POST /v1/messages/count_tokens (Anthropic). Claude routes use Anthropic's exact counter
// (free, never billed). Other models have no public tokenizer we can run here, so the answer is an
// ESTIMATE (about 4 characters per token) and is marked with the header x-gateway-token-count: estimated.
func (d Deps) countTokens(w http.ResponseWriter, r *http.Request) {
	if !d.configured() {
		writeError(w, r, http.StatusServiceUnavailable, kindUnavailable, "Model routing is not configured.")
		return
	}
	key := gwctx.Key(r.Context())
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	mreq, err := ant.ParseCountTokensRequest(body)
	if err != nil {
		var re *chat.RequestError
		errors.As(err, &re)
		writeError(w, r, http.StatusBadRequest, kindBadRequest, re.Msg)
		return
	}
	model, ok := d.lookupModel(w, r, key, mreq.Model)
	if !ok {
		return
	}
	if !model.Capabilities.Chat {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "model_not_supported", "The model '"+model.PublicName+"' cannot be used for chat.")
		return
	}
	w.Header().Set("x-model-used", model.PublicName)

	if cands := d.candidates(r.Context(), key, model, canCount); len(cands) > 0 {
		var out []byte
		t, won, ok := d.exec(r, cands, func(ctx context.Context, a routeAttempt) error {
			var err error
			out, err = a.prov.(providers.TokenCounter).CountTokens(ctx, providers.MessagesCall{Req: mreq, Route: a.route, Cred: a.cred,
				RequestID: gwctx.RequestID(r.Context()), Headers: anthropicHeaders(r)})
			return err
		})
		if !ok {
			d.fail(w, r, model, t)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		setRouteHeaders(w.Header(), won, t.tr)
		w.Header().Set("x-gateway-token-count", "exact")
		_, _ = w.Write(out)
		return
	}

	creq, err := ant.ToChatRequest(mreq)
	if err != nil {
		var re *chat.RequestError
		errors.As(err, &re)
		writeError(w, r, http.StatusBadRequest, kindBadRequest, re.Msg)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("x-gateway-token-count", "estimated")
	_ = json.NewEncoder(w).Encode(map[string]int{"input_tokens": estimateTokens(creq)})
}

// estimateTokens approximates the prompt size: ~4 characters per token, a few tokens of per-message
// overhead, a flat cost per image. Deliberately simple: good enough for context-window checks.
func estimateTokens(req *chat.ChatRequest) int {
	chars, extra := 0, 3
	var msgs []struct {
		Content   json.RawMessage `json:"content"`
		ToolCalls []struct {
			Function struct{ Name, Arguments string } `json:"function"`
		} `json:"tool_calls"`
	}
	_ = json.Unmarshal(req.Raw["messages"], &msgs)
	for _, m := range msgs {
		extra += 4
		var s string
		if json.Unmarshal(m.Content, &s) == nil {
			chars += len([]rune(s))
		} else {
			var parts []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}
			if json.Unmarshal(m.Content, &parts) == nil {
				for _, p := range parts {
					if p.Type == "image_url" {
						extra += 800
					} else {
						chars += len([]rune(p.Text))
					}
				}
			}
		}
		for _, tc := range m.ToolCalls {
			chars += len(tc.Function.Name) + len(tc.Function.Arguments)
		}
	}
	chars += len(req.Raw["tools"])
	return int(math.Ceil(float64(chars)/4.0)) + extra
}
