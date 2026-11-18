package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/router"
	"github.com/selva/ai-gateway/gateway/internal/routing"
	"github.com/selva/ai-gateway/gateway/internal/selection"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"github.com/selva/ai-gateway/gateway/internal/usecase"
)

// Module 3.13b: `model: "auto"`. The selection resolver (3.3) decides THAT a request is auto (from the request, a rule or an agent) and
// its goal and limits; this file decides WHICH model, with the pure scoring engine of module 3.13a (internal/router).
//
// Task detection is synchronous here, unlike the background labelling of 3.11b (decision D5 forbids classifying on the hot path
// because it delays every request; auto requests are the exception because the label is what the choice depends on). The rules and
// the per-system-prompt cache are free; the embedding path has a hard budget and falls back to "general".

// AutoRouter holds what the router reads at request time. nil Deps.Auto = "auto" answers auto_not_available.
type AutoRouter struct {
	Scores   *routing.Scores
	Latency  *routing.Latency
	Sessions routing.Sessions  // nil = no sticky sessions
	Classify UseCaseClassifier // nil = every request is task "general"
	Budget   time.Duration     // for the classifier's embedding call, default 250 ms
}

// autoReq is what the handler hands to the router: which API the body belongs to and the body itself.
type autoReq struct {
	api, body string
	sticky    string // the session key this request is stored under ("" = none)
	pick      string // the model the router picked
	update    func(model string)
}

// setAuto is called by the chat, messages and responses handlers before the model is resolved.
func setAuto(r *http.Request, api string, body []byte) {
	if st := limitsOf(r); st != nil {
		st.auto = &autoReq{api: api, body: string(body)}
	}
}

// autoServed is called when a response has been produced: if a different model than the router's pick answered (failover), the
// session moves to the model that actually worked.
func autoServed(r *http.Request, served string) {
	if st := limitsOf(r); st != nil && st.auto != nil && st.auto.update != nil && st.auto.pick != "" && served != "" && served != st.auto.pick {
		st.auto.update(served)
	}
}

func (d Deps) autoAvailable() bool {
	if d.Auto == nil || d.Models == nil {
		return false
	}
	return true
}

// firstUserKey is a stable fingerprint of how a conversation starts: its system prompt and first user message.
func firstUserKey(api string, body []byte, systemHash string) string {
	var raw map[string]json.RawMessage
	if json.Unmarshal(body, &raw) != nil {
		return ""
	}
	var first json.RawMessage
	switch api {
	case "chat", "messages":
		var msgs []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		}
		_ = json.Unmarshal(raw["messages"], &msgs)
		for _, m := range msgs {
			if m.Role == "user" {
				first = m.Content
				break
			}
		}
	case "responses":
		var items []json.RawMessage
		if json.Unmarshal(raw["input"], &items) == nil && len(items) > 0 {
			first = items[0]
		} else {
			first = raw["input"]
		}
	}
	if len(first) == 0 {
		return ""
	}
	h := sha256.Sum256(append([]byte(systemHash+"\x00"), first...))
	return "conv:" + hex.EncodeToString(h[:12])
}

// routingRecord is the decision as stored on the request row (and shown by the dashboard in 3.13c).
type routingRecord struct {
	Task       string          `json:"task"`
	Difficulty int             `json:"difficulty,omitempty"`
	Source     string          `json:"task_source,omitempty"` // how the task was found: rule | centroid | cache | none
	Goal       string          `json:"goal"`
	Floor      float64         `json:"floor"`
	Chosen     string          `json:"chosen"`
	Sticky     bool            `json:"sticky,omitempty"`
	Session    string          `json:"session,omitempty"` // "header" or "conversation"
	PromptTok  int             `json:"prompt_tokens"`
	OutputTok  int             `json:"expected_output_tokens"`
	TookMs     int64           `json:"took_ms"`
	Ranked     []rankedRecord  `json:"ranked"`
	Dropped    []router.Drop   `json:"dropped,omitempty"`
	Limits     json.RawMessage `json:"limits,omitempty"`
	Explored   bool            `json:"explored,omitempty"` // module 3.14b: this request was an exploration: the runner-up was chosen on purpose
}

type rankedRecord struct {
	Model   string  `json:"model"`
	Score   float64 `json:"score"`
	Quality float64 `json:"quality"`
	QSource string  `json:"quality_source"`
	Samples int     `json:"samples,omitempty"`
	CostUSD float64 `json:"est_cost_usd"`
	P95Ms   float64 `json:"p95_ms,omitempty"`
}

const (
	maxRankedRecorded  = 8
	maxDroppedRecorded = 20
	autoFallbacks      = 2 // the ranked #2 and #3 join failover behind the chosen model
)

func streamOf(body []byte) bool {
	var s struct {
		Stream bool `json:"stream"`
	}
	_ = json.Unmarshal(body, &s)
	return s.Stream
}

// attemptsFor lists the usable (route, credential) pairs of one model, like candidates() but without a trace span per model and with
// the credential lookup remembered per provider for the duration of one routing decision.
func (d Deps) attemptsFor(ctx context.Context, key *keystore.KeyInfo, m *catalog.Model, ok accept, memo map[string][]providers.CredChoice) []routeAttempt {
	var out []routeAttempt
	for _, rt := range m.Routes {
		p := d.Providers.Get(rt.Provider)
		if p == nil || (ok != nil && !ok(p)) {
			continue
		}
		creds, seen := memo[rt.Provider]
		if !seen {
			creds = d.Creds.Resolve(ctx, tenantOf(key), rt.Provider)
			memo[rt.Provider] = creds
		}
		for _, c := range creds {
			out = append(out, routeAttempt{route: rt, prov: p, cred: c.Cred, source: c.Source, credID: c.ID, model: m})
		}
	}
	return out
}

// autoPlan is the router's answer for one request, before sessions are applied.
type autoPlan struct {
	task, source      string
	difficulty        int
	cls               usecase.Result
	promptTok, outTok int
	res               router.Result
	took              time.Duration
}

// planAuto detects the task, builds the candidates and runs the scoring engine. It touches no request state, so the live path
// (routeAuto) and the dashboard's "Why this model?" dry run share it. On failure it returns the engine's reasons as an error.
func (d Deps) planAuto(ctx context.Context, key *keystore.KeyInfo, dec *selection.Decision, api string, body []byte, sysHash string) (autoPlan, *selection.Error) {
	t0 := time.Now()
	p := autoPlan{task: "general", source: "none"}

	// task: free rules, the per-agent cache, then an embedding under a hard budget
	in := usecase.FromAPI(api, body)
	in.OrgID, in.SystemHash = key.OrgID, sysHash
	if d.Auto.Classify != nil {
		budget := d.Auto.Budget
		if budget <= 0 {
			budget = 250 * time.Millisecond
		}
		cctx, cancel := context.WithTimeout(ctx, budget)
		p.cls = d.Auto.Classify.Classify(cctx, in)
		cancel()
		if p.cls.UseCase != "" {
			p.task = p.cls.UseCase
		}
		p.difficulty, p.source = p.cls.Difficulty, p.cls.Source
	}

	// the candidates: every chat model of this org, with what is known about it right now
	p.promptTok = int(estimateTokensJSON(body))
	p.outTok = router.ExpectedOutput(p.task, p.promptTok, int(requestedMaxTokens(body)))
	needStream := streamOf(body)
	var scores *routing.ScoreSet
	if d.Auto.Scores != nil {
		scores = d.Auto.Scores.For(ctx, key.OrgID)
	}
	memo := map[string][]providers.CredChoice{}
	var cands []router.Candidate
	for _, m := range d.Models.List(key.OrgID) {
		if !m.Capabilities.Chat || len(m.Routes) == 0 {
			continue
		}
		c := router.Candidate{
			Model: m.PublicName, InputPrice: m.Routes[0].InputPrice, OutputPrice: m.Routes[0].OutputPrice, ContextTokens: m.ContextLength,
			Vision: m.Capabilities.Vision, Tools: m.Capabilities.Tools, Allowed: modelAllowed(key.AllowedModels, m.PublicName), Healthy: true,
			P95Ms: d.Auto.Latency.P95(m.PublicName),
		}
		if q, ok := scores.Lookup(m.PublicName, p.task); ok {
			c.Quality, c.QualityKnown, c.Samples = q.Value, true, q.Samples
		}
		if c.Allowed { // do not look up credentials for models that cannot be used anyway
			at := d.attemptsFor(ctx, key, m, canStream(needStream), memo)
			c.Routable = len(at) > 0
			if d.Breaker != nil {
				c.Healthy = false
				for _, a := range at {
					if !d.Breaker.Open(breakerKey(a)) {
						c.Healthy = true
						break
					}
				}
			}
		}
		cands = append(cands, c)
	}
	req := router.Request{Goal: dec.Goal, Difficulty: p.difficulty, PromptTokens: p.promptTok, ExpectedOutputTokens: p.outTok,
		NeedsVision: in.HasImages, NeedsTools: in.HasTools, Limits: router.ParseLimits(dec.Limits)}
	res, err := router.Choose(req, cands)
	p.res, p.took = res, time.Since(t0)
	if err != nil {
		msgs := make([]string, 0, 5)
		for i, dr := range res.Dropped {
			if i == 5 {
				msgs = append(msgs, fmt.Sprintf("and %d more", len(res.Dropped)-5))
				break
			}
			msgs = append(msgs, dr.Model+": "+dr.Reason)
		}
		dec.Steps = append(dec.Steps, selection.Step{Step: "auto", Result: "no model can serve this request"})
		return p, &selection.Error{Status: http.StatusBadRequest, Code: "auto_no_model", Message: "No model can serve this request with your policy and limits (" + strings.Join(msgs, "; ") + ")."}
	}
	return p, nil
}

// applyAuto writes the router's choice into the decision: the chosen model first, then the next best ones (failover moves down this
// list), then the agent's own fallbacks.
func applyAuto(dec *selection.Decision, p autoPlan, chosen string, sticky bool, sessionBy string) {
	order := []string{chosen}
	for _, s := range p.res.Ranked {
		if s.Model != chosen && len(order) < 1+autoFallbacks {
			order = append(order, s.Model)
		}
	}
	for _, f := range dec.Fallbacks {
		if !contains(order, f) {
			order = append(order, f)
		}
	}
	dec.Model, dec.Fallbacks = order[0], order[1:]
	why := fmt.Sprintf("auto (goal %s, task %s)", dec.Goal, p.task)
	if sticky {
		why += ", same session"
	}
	dec.Reason = why
	dec.Steps = append(dec.Steps, selection.Step{Step: "auto", Result: fmt.Sprintf("task %s (%s), difficulty %d; %s", p.task, p.source, p.difficulty, p.res.Reason)})
	if sticky {
		dec.Steps = append(dec.Steps, selection.Step{Step: "session", Result: fmt.Sprintf("%s stays the model of this session (%s)", chosen, sessionBy)})
	}
}

// recordOf is the decision as stored on the request row and shown by the dashboard.
func recordOf(p autoPlan, dec *selection.Decision, chosen string, sticky bool, sessionBy string) routingRecord {
	rr := routingRecord{Task: p.task, Difficulty: p.difficulty, Source: p.source, Goal: dec.Goal, Floor: p.res.Floor, Chosen: chosen, Sticky: sticky, Session: sessionBy,
		PromptTok: p.promptTok, OutputTok: p.outTok, TookMs: p.took.Milliseconds(), Limits: dec.Limits}
	for i, s := range p.res.Ranked {
		if i == maxRankedRecorded {
			break
		}
		rr.Ranked = append(rr.Ranked, rankedRecord{Model: s.Model, Score: round4(s.Score), Quality: round4(s.Quality), QSource: qsource(s.Samples), Samples: s.Samples, CostUSD: s.CostUSD, P95Ms: s.P95Ms})
	}
	rr.Dropped = p.res.Dropped
	if len(rr.Dropped) > maxDroppedRecorded {
		rr.Dropped = rr.Dropped[:maxDroppedRecorded]
	}
	return rr
}

// routeAuto fills dec.Model (and its fallbacks, reason and steps) for a request whose mode is auto. It returns an error only when no
// model can serve the request at all.
func (d Deps) routeAuto(w http.ResponseWriter, r *http.Request, key *keystore.KeyInfo, dec *selection.Decision) *selection.Error {
	st := limitsOf(r)
	if st == nil || st.auto == nil {
		return &selection.Error{Status: http.StatusBadRequest, Code: "auto_not_supported", Message: "\"auto\" works for chat completions, messages and responses requests only."}
	}
	sp := trace.From(r.Context()).Start("routing.auto", "", "goal", dec.Goal)
	body := []byte(st.auto.body)
	api := st.auto.api
	rec := recOf(r)
	sysHash, _, _ := promptInfo(api, body)

	plan, perr := d.planAuto(r.Context(), key, dec, api, body, sysHash)
	if rec != nil && plan.cls.UseCase != "" { // labelled here, so the background classifier does not embed this request a second time
		rec.UseCase, rec.Difficulty, rec.Language = plan.cls.UseCase, plan.cls.Difficulty, plan.cls.Language
	}
	if perr != nil {
		sp.End("error", "result", "no_candidate")
		return perr
	}
	res := plan.res

	// sticky sessions: the same session keeps its model while it is still a valid choice
	chosen, sticky, sessionBy := res.Chosen, false, ""
	sid := strings.TrimSpace(r.Header.Get("X-Gateway-Session-Id"))
	if len(sid) > 200 {
		sid = sid[:200]
	}
	if sid != "" {
		sessionBy = "header"
	} else if sid = firstUserKey(api, body, sysHash); sid != "" {
		sessionBy = "conversation"
	}
	// exploration (module 3.14b, opt-in per agent): a small share of requests goes to the runner-up so its quality gets measured. It never
	// touches sessions: the conversation keeps its model, and the explored answer does not move it.
	explored := false
	if pct := router.ParseLimits(dec.Limits).ExplorePct; pct > 0 && len(res.Ranked) >= 2 && float64(rollOf(gwctx.RequestID(r.Context()), "explore")) < pct {
		explored, chosen, sticky = true, res.Ranked[1].Model, false
	}
	var skey string
	if !explored && d.Auto.Sessions != nil && sid != "" {
		skey = routing.SessionKey(key.OrgID, key.ProjectID, dec.Agent, dec.Goal, sid)
		if prev, ok := d.Auto.Sessions.Get(r.Context(), skey); ok && prev != res.Chosen {
			for _, s := range res.Ranked {
				if s.Model == prev {
					chosen, sticky = prev, true
					break
				}
			}
		} else if ok {
			sticky = true
		}
		d.Auto.Sessions.Set(r.Context(), skey, chosen)
	}
	st.auto.sticky, st.auto.pick = skey, chosen
	if skey != "" {
		sessions := d.Auto.Sessions
		st.auto.update = func(model string) { sessions.Set(context.WithoutCancel(r.Context()), skey, model) }
	}

	applyAuto(dec, plan, chosen, sticky, sessionBy)
	if explored {
		dec.Reason += ", exploration (runner-up)"
		dec.Steps = append(dec.Steps, selection.Step{Step: "explore", Result: fmt.Sprintf("this request goes to the runner-up %s (ahead: %s) so its quality can be measured", chosen, res.Chosen)})
	}
	if rec != nil {
		rr := recordOf(plan, dec, chosen, sticky, sessionBy)
		rr.Explored = explored
		if b, err := json.Marshal(rr); err == nil {
			rec.Routing = string(b)
		}
		if explored { // judged by a quality monitor filtered on experiment=explore
			addTag(rec, "experiment", "explore")
		}
	}
	sp.End("ok", "chosen", chosen, "task", plan.task, "candidates", fmt.Sprint(len(res.Ranked)), "sticky", fmt.Sprint(sticky))
	return nil
}

func qsource(samples int) string {
	if samples >= routing.MinTenantSamples {
		return "tenant"
	}
	return "baseline"
}

func round4(v float64) float64 { return math.Round(v*10000) / 10000 }

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
