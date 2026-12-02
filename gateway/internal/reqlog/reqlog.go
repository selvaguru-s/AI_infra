// Package reqlog is the request log pipeline (module 1.18).
//
//	gateway --Emit--> in-memory queue --XADD--> Redis stream gw:requests --worker--> Postgres `requests`
//
// The request path only ever does a non-blocking channel send: a slow or dead Redis can drop log
// records (counted, warned) but can never slow down or fail an API call. The worker acknowledges a
// stream entry only after Postgres accepted it, retries failures, and re-claims entries that a
// crashed worker left pending, so records are at-least-once; inserts ignore duplicates by request_id.
package reqlog

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

const (
	Stream   = "gw:requests"
	Group    = "logworkers"
	maxLen   = 1_000_000 // approximate cap: a stalled worker cannot grow Redis forever
	queueLen = 10_000
)

// Record is one finished API request (no prompt/response bodies, never a secret).
type Record struct {
	RequestID           string            `json:"request_id"`
	CreatedAt           time.Time         `json:"created_at"`
	OrgID               string            `json:"org_id"`
	ProjectID           string            `json:"project_id"`
	KeyID               string            `json:"key_id"`
	KeyPrefix           string            `json:"key_prefix"`
	API                 string            `json:"api"`
	Stream              bool              `json:"stream"`
	ModelRequested      string            `json:"model_requested,omitempty"`
	Model               string            `json:"model,omitempty"`
	Provider            string            `json:"provider,omitempty"`
	CredentialSource    string            `json:"credential_source,omitempty"`
	Status              int               `json:"status"`
	ErrorCode           string            `json:"error_code,omitempty"`
	Outcome             string            `json:"outcome,omitempty"`
	Cache               string            `json:"cache,omitempty"`
	PromptTokens        int               `json:"prompt_tokens"`
	CompletionTokens    int               `json:"completion_tokens"`
	CachedTokens        int               `json:"cached_tokens"`
	CacheCreationTokens int               `json:"cache_creation_tokens"`
	CostUSD             float64           `json:"cost_usd"`
	SavedCostUSD        float64           `json:"saved_cost_usd"`
	SavedTokens         int               `json:"saved_tokens,omitempty"` // a cache hit: the tokens the original call used (module 3.4c)
	BilledUSD           float64           `json:"billed_usd"`             // charged to the customer (provider cost + markup, or the BYOK fee)
	LatencyMS           int64             `json:"latency_ms"`
	TTFTMS              *int64            `json:"ttft_ms,omitempty"`
	Attempts            int               `json:"attempts"`
	RouteTrail          string            `json:"route_trail,omitempty"`
	Tags                map[string]string `json:"tags"`
	EndUser             string            `json:"end_user,omitempty"` // M5: the caller's own end user id (header, body field or the "user" tag); never a gateway identity
	// bodies are present ONLY when the org enabled "store bodies" (capped, see server.maxBodyLog); never sent to Postgres
	RequestBody     string `json:"request_body,omitempty"`
	ResponseBody    string `json:"response_body,omitempty"`
	BodiesTruncated bool   `json:"bodies_truncated,omitempty"`
	// tracing (module 2.6): the trace this request belongs to, the caller's session, and the spans (empty if not sampled)
	TraceID   string `json:"trace_id,omitempty"`
	SessionID string `json:"session_id,omitempty"`
	Spans     []Span `json:"spans,omitempty"`
	// intelligence (module 3.1a). Source: app | playground | eval | monitor (from the key's system purpose, never from tags).
	// Hashes are hex sha256 prefixes of the canonical JSON (system prompt; whole prompt), for savings insights and the
	// classifier cache; the selection/prompt fields are filled by modules 3.3, 3.7 and 3.11 and stay empty until then.
	Source             string `json:"source,omitempty"`
	SystemHash         string `json:"system_hash,omitempty"`
	PromptHash         string `json:"prompt_hash,omitempty"`
	MaxTokensRequested int    `json:"max_tokens_requested,omitempty"`
	Agent              string `json:"agent,omitempty"`
	SelectionMode      string `json:"selection_mode,omitempty"`
	SelectionReason    string `json:"selection_reason,omitempty"`
	RuleID             string `json:"rule_id,omitempty"`
	Cascade            string `json:"cascade,omitempty"` // cascade outcome as JSON (module 3.14a): cheap and strong model, escalated or not, one entry per step with its cost
	Routing            string `json:"routing,omitempty"` // auto router decision as JSON (module 3.13b): task, goal, floor, ranked candidates, dropped models
	UseCase            string `json:"use_case,omitempty"`
	Difficulty         int    `json:"difficulty,omitempty"` // 3.11b: 1-5 heuristic
	Language           string `json:"language,omitempty"`   // 3.11b: ISO code or "und"
	PromptID           string `json:"prompt_id,omitempty"`
	PromptVersion      int    `json:"prompt_version,omitempty"`
	// Azure's own content filter (G1): "input" = it blocked the prompt, "output" = it filtered or cut the answer, "" = nothing.
	// FilterDetail is the compact JSON of the categories that fired, e.g. {"hate":"high"}.
	Filtered     string `json:"filtered,omitempty"`
	FilterDetail string `json:"filter_detail,omitempty"`
	// Phase 4 (G4): what the security guardrails found. GuardrailFlags is the compact list written to the request log
	// ("secrets:block:in,pii:flag:in"); the events (one per guardrail and kind, never the matched text) go to the security stream.
	GuardrailFlags string `json:"guardrail_flags,omitempty"`
	// SecModel: this request needed a model security check (the project's policy has injection, harmful content or names by model on). It is the denominator of the
	// coverage number; the checks that could not run leave security_events rows with the label "unavailable".
	SecModel bool `json:"sec_model,omitempty"`
	// Verdicts are the findings the request path already has (inline mask/block checks). SecIn and SecOut are copies of the request body and
	// the answer for the BACKGROUND checks of guardrails in flag mode, and SecPolicy the policy to check them against. None of these is
	// serialized: the security sink consumes them and forwards the record without them, exactly like TrainReq and TrainResp.
	Verdicts []Verdict `json:"-"`
	SecIn    []byte    `json:"-"`
	SecOut   []byte    `json:"-"`
	// AgentSystem and AgentHosts (G11): the system prompt and the sites named in the request, kept until the answer is checked for a prompt leak or data
	// leaving through links. Not serialized.
	AgentSystem string   `json:"-"`
	AgentHosts  []string `json:"-"`
	SecStream   bool     `json:"-"` // SecOut is the raw SSE bytes of a stream, not one JSON body
	// PIIRestore says what each numbered placeholder ([NAME_1]) put into this request's prompt stands for, so the answer can be put back together. It lives
	// for this request only and is never serialized.
	PIIRestore map[string]string        `json:"-"`
	SecPolicy  *keystore.SecurityPolicy `json:"-"`
	// ClassifyBody is the request body kept until the use-case classifier has run (module 3.11b); it never leaves the gateway.
	ClassifyBody []byte `json:"-"`
	// TrainReq and TrainResp are the caller-format request and answer bytes copied for training-data collection (Phase 5, F3), ONLY
	// when the project switched collection on. They are never serialized (json:"-"), so they cannot reach Redis, Postgres or the
	// request log: the training sink turns them into a masked sample in the gateway and they are dropped before the record goes on.
	TrainReq  []byte `json:"-"`
	TrainResp []byte `json:"-"`
}

// Verdict is what one guardrail found in one request (Phase 4 G4). It never holds the text that matched: only what kind of thing it was and
// how many of them there were.
type Verdict struct {
	Guardrail string  `json:"guardrail"` // secrets | pii | ...
	Source    string  `json:"source"`    // rules | model | azure | llm
	Label     string  `json:"label"`     // what was found: email, card, secret, ...
	Action    string  `json:"action"`    // flag | mask | block (what was done; never stronger than the policy allowed at that point)
	Stage     string  `json:"stage"`     // in | out
	Count     int     `json:"count"`
	Score     float64 `json:"score"`
	LatencyMS float64 `json:"latency_ms"`
	// ChunkHash (M6) is the keyed fingerprint of the text the strongest finding of this verdict came from (injection and harm models), so a person can say "never again".
	ChunkHash string `json:"chunk_hash,omitempty"`
}

// Span is one timed step of a request (auth, cache, a provider attempt, ...). Times are Unix microseconds.
type Span struct {
	SpanID   string            `json:"span_id"`
	ParentID string            `json:"parent_span_id,omitempty"`
	Name     string            `json:"name"`
	StartUS  int64             `json:"start_us"`
	DurUS    int64             `json:"dur_us"`
	Status   string            `json:"status,omitempty"` // ok | error
	Attrs    map[string]string `json:"attrs,omitempty"`
}

// Sink receives finished requests. Emit must never block or fail the caller.
type Sink interface{ Emit(Record) }

// RedisSink queues records and ships them to the stream in batches from a background goroutine.
type RedisSink struct {
	rdb     *redis.Client
	ch      chan Record
	done    chan struct{}
	Dropped atomic.Int64
}

func NewRedisSink(rdb *redis.Client) *RedisSink {
	s := &RedisSink{rdb: rdb, ch: make(chan Record, queueLen), done: make(chan struct{})}
	go s.run()
	return s
}

// Emit is a non-blocking send; a full queue drops the record rather than slow the request.
func (s *RedisSink) Emit(r Record) {
	select {
	case s.ch <- r:
	default:
		if n := s.Dropped.Add(1); n == 1 || n%1000 == 0 {
			slog.Warn("request log queue full, dropping records", "dropped_total", n)
		}
	}
}

// Close stops accepting work and flushes what is queued (bounded by ctx).
func (s *RedisSink) Close(ctx context.Context) {
	close(s.ch)
	select {
	case <-s.done:
	case <-ctx.Done():
	}
}

func (s *RedisSink) run() {
	defer close(s.done)
	batch := make([]Record, 0, 100)
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	flush := func() {
		if len(batch) == 0 {
			return
		}
		s.ship(batch)
		batch = batch[:0]
	}
	for {
		select {
		case r, ok := <-s.ch:
			if !ok {
				flush()
				return
			}
			if batch = append(batch, r); len(batch) >= 100 {
				flush()
			}
		case <-tick.C:
			flush()
		}
	}
}

func (s *RedisSink) ship(batch []Record) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	pipe := s.rdb.Pipeline()
	for _, r := range batch {
		raw, err := json.Marshal(r)
		if err != nil {
			continue
		}
		pipe.XAdd(ctx, &redis.XAddArgs{Stream: Stream, MaxLen: maxLen, Approx: true, Values: map[string]any{"d": raw}})
	}
	if _, err := pipe.Exec(ctx); err != nil {
		s.Dropped.Add(int64(len(batch)))
		slog.Warn("could not write request log records to Redis, dropped", "count", len(batch), "err", err)
	}
}
