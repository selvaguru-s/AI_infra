package server

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/selva/ai-gateway/gateway/internal/selection"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/ratelimit"
)

// ---------------------------------------------------------------- client IP + allowlist

// clientIP returns the caller's address. Forwarding headers are believed ONLY when the TCP peer is a
// configured trusted proxy (e.g. Cloudflare's ranges); otherwise anyone could spoof X-Forwarded-For
// and walk through a key's IP allowlist.
func clientIP(r *http.Request, trusted []netip.Prefix) netip.Addr {
	peer := netip.Addr{}
	if ap, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
		peer = ap.Addr().Unmap()
	} else if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		peer, _ = netip.ParseAddr(host)
		peer = peer.Unmap()
	}
	isTrusted := func(a netip.Addr) bool {
		for _, p := range trusted {
			if p.Contains(a) {
				return true
			}
		}
		return false
	}
	if !peer.IsValid() || !isTrusted(peer) {
		return peer
	}
	for _, h := range []string{"CF-Connecting-IP", "True-Client-IP"} { // set by the proxy itself, not appendable by clients
		if a, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get(h))); err == nil {
			return a.Unmap()
		}
	}
	// X-Forwarded-For: walk from the right, skipping our own proxies; the first other address is the client
	parts := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	for i := len(parts) - 1; i >= 0; i-- {
		a, err := netip.ParseAddr(strings.TrimSpace(parts[i]))
		if err != nil {
			return peer // garbage in the header: do not guess
		}
		a = a.Unmap()
		if !isTrusted(a) {
			return a
		}
	}
	return peer
}

// ipAllowed matches ip against CIDR / single-address entries. Unparseable entries are ignored; a
// non-empty list with no usable entry denies everything (fail closed: a typo must not open a key).
func ipAllowed(list []string, ip netip.Addr) bool {
	if !ip.IsValid() {
		return false
	}
	for _, e := range list {
		e = strings.TrimSpace(e)
		if p, err := netip.ParsePrefix(e); err == nil {
			if p.Masked().Contains(ip) {
				return true
			}
		} else if a, err := netip.ParseAddr(e); err == nil && a.Unmap() == ip {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- limits middleware

type limitKey struct{}

// limitState travels with the request so handlers can reserve tokens and later settle or refund them.
type limitState struct {
	tpmReserved int64
	tpmLimit    int64
	spend       *spendRes  // this request's budget reservation, if the key has a budget
	credit      *creditRes // this request's hold on the org's prepaid credit (module 2.8)
	cacheKey    string     // set when this request is eligible for the exact cache (miss path: stored after success)
	cacheTTL    time.Duration
	selection   *selection.Decision // the model selection outcome (module 3.3c): fallbacks, headers, log fields
	semantic    *semanticState      // set by a semantic-cache miss: what to store after success (module 3.4b)
	auto        *autoReq            // the request body, for the auto router (module 3.13b); set by chat, messages and responses
	carry       cascadeCarry        // what an earlier, rejected cascade step already consumed (module 3.14a)
	cascade     *cascadeRun         // the cascade of this request, if one ran (module 3.14a)
	pin         string              // the provider the caller chose ("bedrock/model" or X-Gateway-Provider): only its routes are tried (session D)
}

func limitsOf(r *http.Request) *limitState {
	st, _ := r.Context().Value(limitKey{}).(*limitState)
	return st
}

// generative endpoints cost money and are counted against requests-per-minute.
var generativePaths = map[string]bool{
	"/v1/chat/completions": true, "/v1/messages": true, "/v1/responses": true,
	"/v1/embeddings": true, "/v1/messages/count_tokens": true,
}

func (d Deps) tooManyRequests(w http.ResponseWriter, r *http.Request, kind string, res ratelimit.Result) {
	w.Header().Set("Retry-After", strconv.Itoa(ratelimit.RetryAfterSeconds(res.RetryAfter)))
	w.Header().Set("x-gateway-limit-type", kind)
	w.Header().Set("x-ratelimit-limit-"+kind, strconv.FormatInt(res.Limit, 10))
	w.Header().Set("x-ratelimit-remaining-"+kind, "0")
	d.Log.Info("rate limited", "request_id", gwctx.RequestID(r.Context()), "key_prefix", gwctx.Key(r.Context()).Prefix, "limit_type", kind,
		"limit_per_minute", res.Limit, "retry_after_ms", res.RetryAfter.Milliseconds())
	writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "rate_limit_exceeded",
		"Rate limit reached for this API key ("+kind+" per minute: "+strconv.FormatInt(res.Limit, 10)+"). Try again in "+
			strconv.Itoa(ratelimit.RetryAfterSeconds(res.RetryAfter))+"s.")
}

// limits runs after authentication, in this order: IP allowlist, then requests per minute. The IP
// check comes FIRST so a blocked address cannot burn a leaked key's rate limit.
func (d Deps) limits(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := gwctx.Key(r.Context())
		lsp := trace.From(r.Context()).Start("limits.check", "")
		if len(key.IPAllowlist) > 0 {
			if ip := clientIP(r, d.TrustedProxies); !ipAllowed(key.IPAllowlist, ip) {
				lsp.End("error", "result", "ip_not_allowed")
				d.Log.Warn("ip not allowed", "request_id", gwctx.RequestID(r.Context()), "key_prefix", key.Prefix, "ip", ip.String())
				writeErrorCode(w, r, http.StatusForbidden, kindForbidden, "ip_not_allowed", "Requests from this IP address are not allowed for this API key.")
				return
			}
		}
		recSetKey(r, key)
		ctx := context.WithValue(r.Context(), limitKey{}, &limitState{})
		r = r.WithContext(ctx)
		if d.Limiter != nil && key.RPM != nil && *key.RPM > 0 && r.Method == http.MethodPost && generativePaths[r.URL.Path] {
			res, err := d.Limiter.Take(ctx, key.ID+":rpm", int64(*key.RPM), 1)
			switch {
			case err != nil: // availability beats strictness: a Redis outage must not take the API down
				slog.Warn("rate limiter unavailable, allowing request", "err", err)
			case !res.Allowed:
				lsp.End("error", "result", "rate_limited", "limit", "requests_per_minute")
				d.tooManyRequests(w, r, "requests", res)
				return
			default:
				w.Header().Set("x-ratelimit-limit-requests", strconv.FormatInt(res.Limit, 10))
				w.Header().Set("x-ratelimit-remaining-requests", strconv.FormatInt(res.Remaining, 10))
			}
		}
		lsp.End("ok")
		next.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------- tokens per minute

const defaultOutputEstimate = 1024

// reserveTokens takes the ESTIMATED tokens of this request from the key's tokens-per-minute bucket
// (false = it already wrote the 429). The estimate is corrected with real usage afterwards
// (settleTokens) or returned in full if the request fails (refundTokens).
func (d Deps) reserveTokens(w http.ResponseWriter, r *http.Request, estimate int64) bool {
	key := gwctx.Key(r.Context())
	st := limitsOf(r)
	if d.Limiter == nil || key.TPM == nil || *key.TPM <= 0 || st == nil {
		return true
	}
	limit := int64(*key.TPM)
	res, err := d.Limiter.Take(r.Context(), key.ID+":tpm", limit, estimate)
	if err != nil {
		slog.Warn("rate limiter unavailable, allowing request", "err", err)
		return true
	}
	if !res.Allowed {
		d.tooManyRequests(w, r, "tokens", res)
		return false
	}
	st.tpmLimit, st.tpmReserved = limit, min(estimate, limit)
	w.Header().Set("x-ratelimit-limit-tokens", strconv.FormatInt(res.Limit, 10))
	w.Header().Set("x-ratelimit-remaining-tokens", strconv.FormatInt(res.Remaining, 10))
	return true
}

func (d Deps) adjustTokens(r *http.Request, delta int64) {
	st := limitsOf(r)
	if d.Limiter == nil || st == nil || st.tpmLimit == 0 || delta == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second) // the request context may already be gone
	defer cancel()
	if err := d.Limiter.Adjust(ctx, gwctx.Key(r.Context()).ID+":tpm", st.tpmLimit, delta); err != nil {
		slog.Warn("rate limiter unavailable, could not settle tokens", "err", err)
	}
}

// settleTokens replaces the estimate with what the provider reported (plus what a rejected cascade step already used).
func (d Deps) settleTokens(r *http.Request, u chat.Usage) {
	if st := limitsOf(r); st != nil && st.tpmReserved > 0 {
		d.adjustTokens(r, int64(u.PromptTokens+u.CompletionTokens)+st.carry.tokens()-st.tpmReserved)
		st.tpmReserved = 0
	}
}

// refundTokens returns the reservation: the request failed. Tokens a rejected cascade step really used stay counted.
func (d Deps) refundTokens(r *http.Request) {
	if st := limitsOf(r); st != nil && st.tpmReserved > 0 {
		d.adjustTokens(r, st.carry.tokens()-st.tpmReserved)
		st.tpmReserved = 0
	}
}

// estimateTokensJSON approximates the prompt size of ANY request body: about 4 characters per token
// of every string VALUE, and a flat 800 per inline data: URL (images). Works for chat, messages,
// responses and embeddings alike without translating them.
func estimateTokensJSON(body []byte) int64 {
	dec := json.NewDecoder(bytes.NewReader(body))
	type frame struct{ obj, key bool }
	var stack []frame
	var chars, extra int64
	for {
		tok, err := dec.Token()
		if err == io.EOF || err != nil {
			break
		}
		switch v := tok.(type) {
		case json.Delim:
			switch v {
			case '{':
				stack = append(stack, frame{obj: true, key: true})
			case '[':
				stack = append(stack, frame{})
			default:
				if len(stack) > 0 {
					stack = stack[:len(stack)-1]
				}
				if n := len(stack); n > 0 && stack[n-1].obj { // the finished value was an object member
					stack[n-1].key = true
				}
			}
		case string:
			if n := len(stack); n > 0 && stack[n-1].obj && stack[n-1].key {
				stack[n-1].key = false // a key, not content
				continue
			}
			if strings.HasPrefix(v, "data:") || looksBinary(v) {
				extra += 800
			} else {
				chars += int64(utf8.RuneCountInString(v))
			}
			if n := len(stack); n > 0 && stack[n-1].obj {
				stack[n-1].key = true
			}
		default: // numbers, bools, null
			if n := len(stack); n > 0 && stack[n-1].obj {
				if stack[n-1].key {
					stack[n-1].key = false
				} else {
					stack[n-1].key = true
				}
			}
		}
	}
	return (chars+3)/4 + extra + 4
}

// looksBinary spots inline binary payloads that are not data: URLs (Anthropic image/document blocks carry
// raw base64 in source.data): a long string of base64 characters with no whitespace. Normal text, even
// a huge document, contains spaces and punctuation within its first kilobyte.
func looksBinary(s string) bool {
	if len(s) < 2048 {
		return false
	}
	for i := 0; i < 1024; i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/', c == '=', c == '-', c == '_':
		default:
			return false
		}
	}
	return true
}

// requestedMaxTokens reads the caller's output limit, whichever API they use.
func requestedMaxTokens(body []byte) int64 {
	var m struct {
		MaxTokens           int64 `json:"max_tokens"`
		MaxCompletionTokens int64 `json:"max_completion_tokens"`
		MaxOutputTokens     int64 `json:"max_output_tokens"`
	}
	_ = json.Unmarshal(body, &m)
	return max(m.MaxTokens, m.MaxCompletionTokens, m.MaxOutputTokens)
}

// estimateParts = prompt estimate and expected output (the caller's max, else a default capped by the
// model's limit; none for embeddings). Used for both the token limit and the cost reservation.
func estimateParts(body []byte, m *catalog.Model, withOutput bool) (in, out int64) {
	in = estimateTokensJSON(body)
	if !withOutput {
		return in, 0
	}
	out = requestedMaxTokens(body)
	if out <= 0 {
		out = defaultOutputEstimate
		if m.MaxOutputTokens != nil && int64(*m.MaxOutputTokens) < out {
			out = int64(*m.MaxOutputTokens)
		}
	}
	return in, out
}

func tpmEstimate(body []byte, m *catalog.Model, withOutput bool) int64 {
	in, out := estimateParts(body, m, withOutput)
	return in + out
}
