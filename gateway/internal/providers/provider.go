// Package providers defines the adapter interface every upstream provider implements, plus the
// registry, credentials lookup, error taxonomy and cost calculation shared by all of them.
package providers

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/responses"
)

// Credential is what an adapter needs to call a provider on someone's behalf.
type Credential struct {
	APIKey  string
	BaseURL string // optional override (mock servers, regional endpoints, a tenant's Azure endpoint)
	Region  string // AWS region (Bedrock): the runtime endpoint is built from it when BaseURL is empty
}

// String and GoString keep the secret out of logs and error messages if a Credential is ever printed.
func (c Credential) String() string {
	return "Credential{key: [redacted], base_url: " + c.BaseURL + ", region: " + c.Region + "}"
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
	MaxOutputTokens int  // the model's output limit from the catalog (0 = unknown); used when a provider requires max_tokens
	PromptCache     bool // project opted in (3.5b): Anthropic adapter marks a long stable system prompt with cache_control
}

// MessagesCall is a request that arrived in Anthropic format. Adapters that implement
// AnthropicNative serve it directly, so nothing the Anthropic API supports (prompt caching, thinking,
// beta features) is lost in translation.
type MessagesCall struct {
	Req       *anthropic.MessagesRequest
	Route     catalog.Route
	Cred      Credential
	RequestID string
	Headers   http.Header // caller's anthropic-version / anthropic-beta (already filtered)
}

type MessagesResult struct {
	Body              []byte // Anthropic-shaped JSON, passed to the caller unchanged
	Usage             chat.Usage
	ProviderRequestID string
}

// AnthropicNative is implemented by providers that speak the Anthropic Messages API natively.
type AnthropicNative interface {
	Messages(ctx context.Context, call MessagesCall) (*MessagesResult, error)
	// MessagesStream streams the native Anthropic events untouched (Event + Data per chunk).
	// Each chunk's Usage, when set, is the CUMULATIVE usage so far (canonical meaning).
	MessagesStream(ctx context.Context, call MessagesCall) (ChatStream, error)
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

// TokenCounter is implemented by providers with a native token-counting API (Anthropic).
type TokenCounter interface {
	// CountTokens returns the provider's response body ({"input_tokens": N}) unchanged.
	CountTokens(ctx context.Context, call MessagesCall) ([]byte, error)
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

type Registry struct{ byName map[string]Provider }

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
	return r.byName[name]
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
	return &http.Client{Transport: &http.Transport{
		MaxIdleConns: 200, MaxIdleConnsPerHost: 100, IdleConnTimeout: 90 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second, ForceAttemptHTTP2: true,
		DialContext: (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
	}}
}

// TransportError classifies a failure to talk to the provider at all (no HTTP status).
func TransportError(ctx context.Context, provider string, err error) *Error {
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return &Error{Provider: provider, Kind: KindTimeout, Message: "request to provider timed out", Cause: err}
	}
	return &Error{Provider: provider, Kind: KindNetwork, Message: "could not reach provider", Cause: err}
}
