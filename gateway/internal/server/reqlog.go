package server

import (
	"context"
	"encoding/json"
	"hash/fnv"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/systemkey"
	"github.com/selva/ai-gateway/gateway/internal/trace"
)

type recKey struct{}

// recOf returns the request's log record (nil outside the logging middleware). Handlers fill it in
// as they learn things; accessLog emits it once the response is complete.
func recOf(r *http.Request) *reqlog.Record {
	rec, _ := r.Context().Value(recKey{}).(*reqlog.Record)
	return rec
}

func withRec(ctx context.Context, rec *reqlog.Record) context.Context {
	return context.WithValue(ctx, recKey{}, rec)
}

var logAPIs = map[string]string{
	"/v1/chat/completions": "chat", "/v1/messages": "messages", "/v1/responses": "responses",
	"/v1/embeddings": "embeddings", "/v1/messages/count_tokens": "count_tokens",
}

// recSetKey stamps tenant identity (from the authenticated key only) on the record.
func recSetKey(r *http.Request, k *keystore.KeyInfo) {
	if rec := recOf(r); rec != nil {
		rec.OrgID, rec.ProjectID, rec.KeyID, rec.KeyPrefix = k.OrgID, k.ProjectID, k.ID, k.Prefix
		rec.Tags = requestTags(k, r.Header.Get("x-gateway-tags"))
		rec.Source = systemkey.Source(k.SystemPurpose)
	}
}

var tagKeyRE = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,40}$`)

// requestTags merges the key's default tags with the caller's "x-gateway-tags: a=b,c=d" header (the
// header wins). Invalid or excess entries are ignored: tags must never make a request fail.
func requestTags(k *keystore.KeyInfo, header string) map[string]string {
	tags := map[string]string{}
	put := func(key, val string) {
		if tagKeyRE.MatchString(key) && len(val) <= 100 && (len(tags) < 10 || tags[key] != "") {
			tags[key] = val
		}
	}
	for key, v := range k.DefaultTags {
		if s, ok := v.(string); ok {
			put(key, s)
		}
	}
	for _, part := range strings.Split(header, ",") {
		if key, val, ok := strings.Cut(strings.TrimSpace(part), "="); ok {
			put(strings.TrimSpace(key), strings.TrimSpace(val))
		}
	}
	return tags
}

// recServed records which model/provider answered and what it cost.
func recServed(r *http.Request, requested string, model *catalog.Model, won routeAttempt, usage *chat.Usage) {
	rec := recOf(r)
	if rec == nil {
		return
	}
	rec.ModelRequested, rec.Model, rec.Provider, rec.CredentialSource = requested, model.PublicName, won.route.Provider, string(won.source)
	autoServed(r, model.PublicName) // a failover answer moves an auto session to the model that worked
	if usage != nil {
		rec.PromptTokens, rec.CompletionTokens = usage.PromptTokens, usage.CompletionTokens
		rec.CachedTokens, rec.CacheCreationTokens = usage.CachedTokens, usage.CacheCreationTokens
		rec.CostUSD = providers.Cost(won.route, *usage)
		if st := limitsOf(r); st != nil && st.carry.any() { // a rejected cascade step was paid for too
			rec.PromptTokens, rec.CompletionTokens = rec.PromptTokens+st.carry.prompt, rec.CompletionTokens+st.carry.completion
			rec.CostUSD += st.carry.costUSD
		}
	}
}

// finishRec completes the record from the response and emits it. Only authenticated generative calls are logged.
func finishRec(sinks []reqlog.Sink, rec *reqlog.Record, r *http.Request, sw *statusWriter, start time.Time, now time.Time, tr *trace.Trace, ratio float64) {
	api, ok := logAPIs[r.URL.Path]
	if len(sinks) == 0 || rec.KeyID == "" || !ok || r.Method != http.MethodPost {
		return
	}
	h := sw.Header()
	// millisecond precision at the source: Postgres rounds to microseconds, ClickHouse stores milliseconds, and created_at is
	// part of the ClickHouse sort key (dedup identity), so every store must see the identical value
	rec.RequestID, rec.CreatedAt, rec.API = gwctx.RequestID(r.Context()), start.UTC().Truncate(time.Millisecond), api
	rec.Status, rec.LatencyMS = sw.status, now.Sub(start).Milliseconds()
	if rec.Status == 0 {
		rec.Status = http.StatusOK
	}
	rec.Cache = h.Get("x-gateway-cache")
	if rec.Cache != "hit" && rec.Cache != "miss" && rec.Cache != "bypass" && rec.Cache != "semantic" {
		rec.Cache = ""
	}
	rec.RouteTrail = h.Get("x-gateway-route-trail")
	if rec.RouteTrail != "" {
		rec.Attempts = strings.Count(rec.RouteTrail, ",") + 1 - strings.Count(rec.RouteTrail, "=circuit_open")
	}
	if rec.Tags == nil {
		rec.Tags = map[string]string{}
	}
	if trace.Sampled(tr.ID, ratio) || rec.Status >= 500 {
		rec.Spans = append(tr.Spans(), rootSpan(tr, rec, r, start, now))
	}
	for _, s := range sinks {
		s.Emit(*rec)
	}
}

// maxBodyLog caps each stored body: the request log must stay small and a huge prompt must not bloat Redis/ClickHouse.
const maxBodyLog = 16 << 10

// clip cuts s to max bytes on a UTF-8 boundary and says whether it had to.
func clip(s string, max int) (string, bool) {
	if len(s) <= max {
		return s, false
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut], true
}

// recRequestBody keeps the request body for the log, ONLY if the org switched on body storage.
func recRequestBody(r *http.Request, key *keystore.KeyInfo, body []byte) {
	if rec := recOf(r); rec != nil && key.StoreBodies {
		var t bool
		rec.RequestBody, t = clip(string(body), maxBodyLog)
		rec.BodiesTruncated = rec.BodiesTruncated || t
	}
}

func recResponseBody(r *http.Request, key *keystore.KeyInfo, body []byte) {
	if rec := recOf(r); rec != nil && key.StoreBodies {
		var t bool
		rec.ResponseBody, t = clip(string(body), maxBodyLog)
		rec.BodiesTruncated = rec.BodiesTruncated || t
	}
}

// rootSpan is the span of the whole request; every other span is its child (or a child of a provider attempt).
func rootSpan(tr *trace.Trace, rec *reqlog.Record, r *http.Request, start, end time.Time) reqlog.Span {
	a := map[string]string{
		"http.request.method": r.Method, "url.path": r.URL.Path, "http.response.status_code": strconv.Itoa(rec.Status),
		"org.id": rec.OrgID, "project.id": rec.ProjectID, "gateway.key_prefix": rec.KeyPrefix, "gateway.api": rec.API, "gateway.stream": strconv.FormatBool(rec.Stream),
	}
	set := func(k, v string) {
		if v != "" {
			a[k] = v
		}
	}
	set("gen_ai.request.model", rec.ModelRequested)
	set("gen_ai.response.model", rec.Model)
	set("gen_ai.system", rec.Provider)
	set("gateway.credential_source", rec.CredentialSource)
	set("gateway.cache", rec.Cache)
	set("gateway.route_trail", rec.RouteTrail)
	set("gateway.error_code", rec.ErrorCode)
	set("gateway.outcome", rec.Outcome)
	set("session.id", rec.SessionID)
	set("tenant.trace_id", tr.TenantID)
	if rec.PromptTokens > 0 || rec.CompletionTokens > 0 {
		a["gen_ai.usage.input_tokens"] = strconv.Itoa(rec.PromptTokens)
		a["gen_ai.usage.output_tokens"] = strconv.Itoa(rec.CompletionTokens)
	}
	status := "ok"
	if rec.Status >= 500 || rec.Outcome == "upstream_error" {
		status = "error"
	}
	return reqlog.Span{SpanID: tr.RootID, ParentID: tr.ParentID, Name: r.Method + " " + r.URL.Path, StartUS: start.UnixMicro(), DurUS: max(end.Sub(start).Microseconds(), 0), Status: status, Attrs: a}
}

// addTag sets a gateway tag on the request record (module 3.14b: experiment=canary / experiment=explore).
func addTag(rec *reqlog.Record, k, v string) {
	if rec.Tags == nil {
		rec.Tags = map[string]string{}
	}
	rec.Tags[k] = v
}

// rollOf maps a request id to a number 0-99, different for every salt, so "10% of requests" is a property of the id (testable, and the
// same id always lands on the same side). FNV-1a is fast and spreads sequential ids well enough for a percentage.
func rollOf(requestID, salt string) int {
	h := fnv.New32a()
	_, _ = h.Write([]byte(salt + ":" + requestID))
	return int(h.Sum32() % 100)
}

// maxEndUserLen is the longest end user id kept. A longer one is cut, never rejected: an id must never make a request fail.
const maxEndUserLen = 128

// cleanEndUser trims an id and drops it when it has control characters or nothing is left.
func cleanEndUser(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	for _, c := range s {
		if c < 0x20 || c == 0x7f {
			return ""
		}
	}
	if len(s) > maxEndUserLen {
		s = strings.ToValidUTF8(s[:maxEndUserLen], "")
	}
	return s
}

// recEndUser stamps the caller's end user id on the record (M5). Order: the x-end-user-id header, then the body field the API's own SDKs have for it
// (OpenAI-style "user", Anthropic's metadata.user_id), then the "user" tag. Only the header is read when it is there; otherwise the body is scanned once for
// those two fields (nothing is kept from it).
func recEndUser(r *http.Request, body []byte) {
	rec := recOf(r)
	if rec == nil || rec.EndUser != "" {
		return
	}
	if v := cleanEndUser(r.Header.Get("x-end-user-id")); v != "" {
		rec.EndUser = v
		return
	}
	var f struct {
		User     json.RawMessage `json:"user"`
		Metadata struct {
			UserID json.RawMessage `json:"user_id"`
		} `json:"metadata"`
	}
	if json.Unmarshal(body, &f) == nil {
		for _, raw := range []json.RawMessage{f.User, f.Metadata.UserID} {
			var s string
			if len(raw) > 0 && json.Unmarshal(raw, &s) == nil {
				if v := cleanEndUser(s); v != "" {
					rec.EndUser = v
					return
				}
			}
		}
	}
	rec.EndUser = cleanEndUser(rec.Tags["user"])
}
