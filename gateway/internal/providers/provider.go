// Package providers defines the adapter interface every upstream provider implements, plus the
// registry, credentials lookup, error taxonomy and cost calculation shared by all of them.
package providers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/responses"
)

// Credential is what an adapter needs to call a provider on someone's behalf.
type Credential struct {
	APIKey  string
	BaseURL string // optional override (mock servers, regional endpoints, a tenant's Azure endpoint)
}

// String and GoString keep the secret out of logs and error messages if a Credential is ever printed.
func (c Credential) String() string {
	return "Credential{key: [redacted], base_url: " + c.BaseURL + "}"
}
func (c Credential) GoString() string { return c.String() }

// Credentials resolves which key to use. Platform keys come from env for now; BYOK via Vault
// arrives in module 1.14.
type Credentials interface {
	Get(ctx context.Context, orgID, projectID, provider string) (Credential, bool)
}

type ChatCall struct {
	Req             *chat.ChatRequest
	Route           catalog.Route
	Cred            Credential
	RequestID       string
	MaxOutputTokens int // the model's output limit from the catalog (0 = unknown); used when a provider requires max_tokens
}

type EmbeddingsCall struct {
	Req       *chat.EmbeddingsRequest
	Route     catalog.Route
	Cred      Credential
	RequestID string
}

type EmbeddingsResult struct {
	Body              []byte // OpenAI-shaped JSON, passed to the caller unchanged
	Usage             chat.Usage
	ProviderRequestID string
}

// Embedder is implemented by providers that offer an OpenAI-style embeddings API.
type Embedder interface {
	Embeddings(ctx context.Context, call EmbeddingsCall) (*EmbeddingsResult, error)
	SupportsEmbeddings() bool
}

type ResponsesCall struct {
	Req       *responses.Request
	Route     catalog.Route
	Cred      Credential
	RequestID string
}

type ResponsesResult struct {
	Body              []byte // Responses-API JSON, passed to the caller unchanged
	Usage             chat.Usage
	ProviderRequestID string
}

// ResponsesNative is implemented by providers that serve OpenAI's Responses API themselves
// (OpenAI, Azure OpenAI v1). Other providers are reached by translating to chat completions.
type ResponsesNative interface {
	SupportsResponses() bool
	Responses(ctx context.Context, call ResponsesCall) (*ResponsesResult, error)
	// ResponsesStream yields the native events untouched (Event + Data); the chunk carrying the
	// terminal response.completed / response.incomplete event has Usage set.
	ResponsesStream(ctx context.Context, call ResponsesCall) (ChatStream, error)
}

// StreamCapable lets an adapter say it cannot stream (yet); such routes are skipped for stream:true.
type StreamCapable interface{ SupportsStreaming() bool }

// NewStatusError classifies a provider HTTP error status. Shared by all adapters so failover
// rules (module 1.13) are identical everywhere.
func NewStatusError(provider string, status int, retryAfter, msg, code string) *Error {
	e := &Error{Provider: provider, Status: status, Message: msg, Code: code}
	if e.Message == "" {
		e.Message = "provider returned HTTP " + strconv.Itoa(status)
	}
	switch {
	case status == 401 || status == 403:
		e.Kind = KindAuth
	case status == 429:
		e.Kind = KindRateLimit
		if secs, err := strconv.Atoi(retryAfter); err == nil && secs >= 0 {
			e.RetryAfter = time.Duration(secs) * time.Second
		}
	case status == 408:
		e.Kind = KindTimeout
	case status == 404 || status == 402 || status >= 500:
		// 404 = our route/model id is wrong; 402 = OUR account with the provider is out of credit:
		// either way this route is unusable (not the caller's fault) and another route may work
		e.Kind = KindServer
	default:
		e.Kind = KindBadRequest // 400, 413, 422 ...: the caller's problem
	}
	return e
}

type ChatResult struct {
	Body              []byte // OpenAI-shaped JSON, passed to the caller unchanged
	Usage             chat.Usage
	ProviderRequestID string
}

// StreamChunk is one OpenAI-shaped SSE event payload (the JSON after "data: ").
type StreamChunk struct {
	Event     string // SSE event name; empty for OpenAI-style streams, set for Anthropic-style streams
	Data      []byte
	Usage     *chat.Usage // set on the chunk that reports token usage
	UsageOnly bool        // the chunk exists only to carry usage (empty choices); drop it if the caller did not ask
}

// ChatStream yields chunks until io.EOF (normal end). Any other error is a *Error and means the
// stream broke. Close must be safe to call at any time and aborts the upstream request.
type ChatStream interface {
	Next() (*StreamChunk, error)
	Close() error
}

// Provider maps the canonical (OpenAI-shaped) request to one provider's API and back.
type Provider interface {
	Name() string
	Chat(ctx context.Context, call ChatCall) (*ChatResult, error)
	// ChatStream starts a streaming call. It returns once the upstream accepted the request
	// (status 200); errors before that point are returned directly so the caller can still
	// answer with a normal HTTP error or fail over.
	ChatStream(ctx context.Context, call ChatCall) (ChatStream, error)
}

type ErrKind int

const (
	KindBadRequest ErrKind = iota // the caller's request is wrong (400/413/422): never fail over
	KindAuth                      // OUR credential was rejected (401/403): a platform problem, not the caller's
	KindRateLimit                 // 429
	KindServer                    // 5xx, or an unusable route (404)
	KindTimeout
	KindNetwork
)

// Error is a provider failure, classified so the router (module 1.13) can decide on failover.
type Error struct {
	Provider   string
	Kind       ErrKind
	Status     int // upstream HTTP status, 0 if none
	Message    string
	Code       string
	RetryAfter time.Duration
	Cause      error
	// Filter: the categories Azure's content filter blocked, when this is a content_filter refusal (code "content_filter")
	Filter map[string]string
}

func (e *Error) Error() string {
	return fmt.Sprintf("%s: kind=%d status=%d: %s", e.Provider, e.Kind, e.Status, e.Message)
}
func (e *Error) Unwrap() error { return e.Cause }

// Retryable: fail over on 429, 5xx, timeouts and connection errors only.
func (e *Error) Retryable() bool {
	switch e.Kind {
	case KindRateLimit, KindServer, KindTimeout, KindNetwork:
		return true
	}
	return false
}

// Registry maps provider ids to adapters. It can grow while the gateway runs (an operator adds an
// Azure resource): Register is safe to call concurrently with Get.
type Registry struct {
	mu     sync.RWMutex
	byName map[string]Provider
}

func NewRegistry(ps ...Provider) *Registry {
	r := &Registry{byName: map[string]Provider{}}
	for _, p := range ps {
		r.byName[p.Name()] = p
	}
	return r
}

func (r *Registry) Get(name string) Provider {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.byName[name]
}

// Register adds an adapter under its name unless that name is already taken; it reports whether it was added.
func (r *Registry) Register(p Provider) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, taken := r.byName[p.Name()]; taken {
		return false
	}
	r.byName[p.Name()] = p
	return true
}

// Cost returns USD for one call from the provider-reported usage (token counts differ between
// providers, so we never estimate on the gateway side). Cached prompt tokens use the cached price.
func Cost(route catalog.Route, u chat.Usage) float64 {
	cached := min(u.CachedTokens, u.PromptTokens)
	created := min(u.CacheCreationTokens, u.PromptTokens-cached)
	cachedPrice := route.InputPrice
	if route.CachedInputPrice != nil {
		cachedPrice = *route.CachedInputPrice
	}
	// Anthropic bills 5-minute cache writes at 1.25x the input price (no catalog column yet).
	createPrice := route.InputPrice * 1.25
	return (float64(u.PromptTokens-cached-created)*route.InputPrice +
		float64(cached)*cachedPrice +
		float64(created)*createPrice +
		float64(u.CompletionTokens)*route.OutputPrice) / 1e6
}

// NewHTTPClient returns the client adapters use for upstream calls. There is deliberately no
// client-level timeout: the caller's context carries the deadline and cancels streams.
func NewHTTPClient() *http.Client {
	return &http.Client{Transport: &freshConnRetry{base: &http.Transport{
		MaxIdleConns: 200, MaxIdleConnsPerHost: 100, IdleConnTimeout: 90 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second, ForceAttemptHTTP2: true,
		DialContext: (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
	}}}
}

// freshConnRetry retries a request ONCE when a brand-new connection to the provider dies with a bare EOF or reset before any
// response byte arrives. Found in R1: Azure closes about one in five new connections during setup (TLS handshake, ~20 ms, no request
// byte sent) and sometimes right after connecting. Go's own transport only retries connections it had reused, and with a single
// provider there is nothing to fail over to.
// Deliberately narrow: never for a reused connection (Go handles those), timeouts or HTTP errors, and only when the body can be
// replayed. A failure before the connection was obtained sent nothing, so that retry is always safe; if the connection was obtained
// and then closed without an answer, the provider may have received the request, so (rarely) the call could run twice.
type freshConnRetry struct{ base http.RoundTripper }

func (t *freshConnRetry) RoundTrip(req *http.Request) (*http.Response, error) {
	const maxSetupAttempts = 5 // each new connection failed about 1 time in 5 in R1 (3 tries still left ~1% failures); a failed setup costs ~20 ms
	for attempt := 1; ; attempt++ {
		var got, reused bool
		trace := &httptrace.ClientTrace{GotConn: func(i httptrace.GotConnInfo) { got, reused = true, i.Reused }}
		resp, err := t.base.RoundTrip(req.WithContext(httptrace.WithClientTrace(req.Context(), trace)))
		if err == nil || reused || !closedBeforeResponse(err) || req.Context().Err() != nil {
			return resp, err
		}
		// no connection was obtained: nothing was sent, so trying again is always safe; a connection that was obtained and then
		// closed without an answer gets a single retry (the request may have arrived)
		if (got && attempt >= 2) || attempt >= maxSetupAttempts {
			return resp, err
		}
		retry := req.Clone(req.Context())
		if req.Body != nil && req.Body != http.NoBody {
			if req.GetBody == nil {
				return resp, err
			}
			b, gerr := req.GetBody()
			if gerr != nil {
				return resp, err
			}
			retry.Body = b
		}
		req = retry
	}
}

// CloseIdleConnections lets http.Client.CloseIdleConnections reach the wrapped transport.
func (t *freshConnRetry) CloseIdleConnections() {
	if c, ok := t.base.(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

// closedBeforeResponse: the connection ended with a bare EOF or a reset, i.e. no response at all (not a timeout, not a TLS error).
func closedBeforeResponse(err error) bool {
	return errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, syscall.ECONNRESET)
}

// TransportError classifies a failure to talk to the provider at all (no HTTP status).
func TransportError(ctx context.Context, provider string, err error) *Error {
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return &Error{Provider: provider, Kind: KindTimeout, Message: "request to provider timed out", Cause: err}
	}
	return &Error{Provider: provider, Kind: KindNetwork, Message: "could not reach provider", Cause: err}
}
