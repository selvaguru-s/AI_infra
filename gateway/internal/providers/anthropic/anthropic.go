// Package anthropic is the adapter for the Anthropic Messages API. It serves two kinds of callers:
//   - OpenAI-format requests (Chat): translated to Messages and back;
//   - Anthropic-format requests (Messages): sent through untouched, so prompt caching, thinking and
//     beta features keep working exactly as with the real API.
package anthropic

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const (
	defaultBaseURL   = "https://api.anthropic.com"
	defaultVersion   = "2023-06-01"
	maxRespBytes     = 32 << 20
	fallbackMaxToken = 4096 // used when the catalog has no output limit for the model
	defaultMaxCap    = 8192 // default max_tokens for callers that give none, capped to keep latency sane
)

type Adapter struct{ hc *http.Client }

func New() *Adapter { return &Adapter{hc: providers.NewHTTPClient()} }

func (a *Adapter) Name() string { return "anthropic" }

func (a *Adapter) SupportsStreaming() bool { return true }

// Chat serves an OpenAI-format request.
func (a *Adapter) Chat(ctx context.Context, call providers.ChatCall) (*providers.ChatResult, error) {
	def := fallbackMaxToken
	if call.MaxOutputTokens > 0 {
		def = min(call.MaxOutputTokens, defaultMaxCap)
	}
	body, err := ant.FromChatRequest(call.Req, def)
	if err != nil {
		return nil, err // *chat.RequestError: the caller's request cannot be expressed for Anthropic
	}
	if call.PromptCache {
		ant.MarkSystemCacheable(body)
	}
	body["model"] = call.Route.ProviderModelID
	raw, _ := json.Marshal(body)

	respBody, reqID, perr := a.post(ctx, call.Cred, raw, nil, call.RequestID)
	if perr != nil {
		return nil, perr
	}
	out, usage, _, err := ant.ToChatResponse(respBody, time.Now())
	if err != nil {
		return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 200,
			Message: "provider returned an unreadable response: " + err.Error(), Cause: err}
	}
	return &providers.ChatResult{Body: out, Usage: usage, ProviderRequestID: reqID}, nil
}

// Messages serves an Anthropic-format request natively (only the model id is rewritten).
func (a *Adapter) Messages(ctx context.Context, call providers.MessagesCall) (*providers.MessagesResult, error) {
	respBody, reqID, perr := a.post(ctx, call.Cred, call.Req.Body(call.Route.ProviderModelID), call.Headers, call.RequestID)
	if perr != nil {
		return nil, perr
	}
	usage, err := ant.ParseUsage(respBody)
	if err != nil {
		return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 200,
			Message: "provider returned an unreadable response: " + err.Error(), Cause: err}
	}
	return &providers.MessagesResult{Body: respBody, Usage: usage, ProviderRequestID: reqID}, nil
}

// do sends one request to the Messages API and returns the response (body unread) or a classified error.
// Non-200 answers are fully read and converted to *providers.Error here.
func (a *Adapter) do(ctx context.Context, cred providers.Credential, body []byte, clientHdr http.Header, requestID string, stream bool) (*http.Response, *providers.Error) {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/messages", bytes.NewReader(body))
	if err != nil {
		return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("x-api-key", cred.APIKey)
	req.Header.Set("Content-Type", "application/json")
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	version := defaultVersion
	if v := clientHdr.Get("anthropic-version"); v != "" {
		version = v
	}
	req.Header.Set("anthropic-version", version)
	if beta := clientHdr.Get("anthropic-beta"); beta != "" {
		req.Header.Set("anthropic-beta", beta)
	}
	if requestID != "" {
		req.Header.Set("X-Client-Request-Id", requestID)
	}

	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, providers.TransportError(ctx, "anthropic", err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		var e struct {
			Error struct {
				Type    string `json:"type"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(respBody, &e)
		return nil, providers.NewStatusError("anthropic", resp.StatusCode, resp.Header.Get("Retry-After"), e.Error.Message, e.Error.Type)
	}
	return resp, nil
}

func (a *Adapter) post(ctx context.Context, cred providers.Credential, body []byte, clientHdr http.Header, requestID string) ([]byte, string, *providers.Error) {
	resp, perr := a.do(ctx, cred, body, clientHdr, requestID, false)
	if perr != nil {
		return nil, "", perr
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return nil, "", providers.TransportError(ctx, "anthropic", err)
	}
	return respBody, resp.Header.Get("request-id"), nil
}

// CountTokens calls Anthropic's token counting API (free, not billed) and returns its body untouched.
func (a *Adapter) CountTokens(ctx context.Context, call providers.MessagesCall) ([]byte, error) {
	base := strings.TrimRight(call.Cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/messages/count_tokens", bytes.NewReader(call.Req.CountBody(call.Route.ProviderModelID)))
	if err != nil {
		return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("x-api-key", call.Cred.APIKey)
	req.Header.Set("Content-Type", "application/json")
	version := defaultVersion
	if v := call.Headers.Get("anthropic-version"); v != "" {
		version = v
	}
	req.Header.Set("anthropic-version", version)
	if beta := call.Headers.Get("anthropic-beta"); beta != "" {
		req.Header.Set("anthropic-beta", beta)
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, providers.TransportError(ctx, "anthropic", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, providers.TransportError(ctx, "anthropic", err)
	}
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error struct{ Type, Message string } `json:"error"`
		}
		_ = json.Unmarshal(body, &e)
		return nil, providers.NewStatusError("anthropic", resp.StatusCode, resp.Header.Get("Retry-After"), e.Error.Message, e.Error.Type)
	}
	var ok struct {
		InputTokens *int `json:"input_tokens"`
	}
	if json.Unmarshal(body, &ok) != nil || ok.InputTokens == nil {
		return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable token count"}
	}
	return body, nil
}

// ValidateKey checks a key with a free "list models" call.
func (a *Adapter) ValidateKey(ctx context.Context, cred providers.Credential) error {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/v1/models?limit=1", nil)
	if err != nil {
		return &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("x-api-key", cred.APIKey)
	req.Header.Set("anthropic-version", defaultVersion)
	resp, err := a.hc.Do(req)
	if err != nil {
		return providers.TransportError(ctx, "anthropic", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error struct{ Type, Message string } `json:"error"`
		}
		_ = json.Unmarshal(body, &e)
		return providers.NewStatusError("anthropic", resp.StatusCode, resp.Header.Get("Retry-After"), e.Error.Message, e.Error.Type)
	}
	return nil
}
