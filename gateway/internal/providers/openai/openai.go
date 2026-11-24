// Package openai is the adapter for OpenAI (and OpenAI-compatible providers): chat completions,
// embeddings and the Responses API.
package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const maxRespBytes = 32 << 20

// Adapter speaks the OpenAI chat-completions protocol. It serves OpenAI itself and any
// OpenAI-compatible provider (DeepSeek, OpenRouter ...): only name, default URL and a few quirks differ.
type Adapter struct {
	hc      *http.Client
	name    string
	baseURL string // default base URL, used when the credential has no override
	prefix  string // path prefix before the endpoint name: base + prefix + "/chat/completions"
	// renameMaxTokens: newer OpenAI models want max_completion_tokens instead of max_tokens
	renameMaxTokens bool
	// auth: header carrying the key; "" = "Authorization: Bearer <key>", "api-key" = Azure style
	authHeader string
	// urlFor builds the request URL for an endpoint ("chat/completions", "embeddings", "responses");
	// Azure puts the deployment in the path. nil = base + prefix + "/" + endpoint
	urlFor func(base, model, endpoint string) string
	// noEmbeddings / noResponses: the provider does not offer that API
	noEmbeddings, noResponses bool
}

func New() *Adapter {
	return &Adapter{hc: providers.NewHTTPClient(), name: "openai", baseURL: "https://api.openai.com",
		prefix: "/v1", renameMaxTokens: true}
}

// NewDeepSeek: DeepSeek's API is OpenAI-compatible (its chat path has no /v1 prefix). It reports
// cache hits as usage.prompt_cache_hit_tokens (handled in chat.ParseUsage) and returns
// reasoning_content from deepseek-reasoner, which is passed through untouched.
func NewDeepSeek() *Adapter {
	return &Adapter{hc: providers.NewHTTPClient(), name: "deepseek", baseURL: "https://api.deepseek.com",
		noEmbeddings: true, noResponses: true}
}

// NewAzure: Azure OpenAI. Each customer resource has its own endpoint (credential BaseURL, e.g.
// https://myresource.openai.azure.com) and models are reached through DEPLOYMENTS whose names the
// resource owner chooses: the catalog's provider_model_id is the deployment name (convention: name
// the deployment exactly like the model, e.g. "gpt-5"). Auth is the `api-key` header.
//
// apiVersion == "" uses the newer "v1" API (POST /openai/v1/chat/completions, deployment name in the
// `model` field, no api-version needed). A non-empty apiVersion (e.g. "2024-10-21") uses the classic
// API: POST /openai/deployments/<deployment>/chat/completions?api-version=<apiVersion>.
func NewAzure(apiVersion string) *Adapter { return NewAzureNamed("azure-openai", apiVersion) }

// NewAzureNamed is NewAzure under another provider id: every Azure resource or region (azure-swedencentral,
// azure-eastus2 ...) is its own provider, so failover, circuit breakers and status see them separately.
func NewAzureNamed(name, apiVersion string) *Adapter {
	a := &Adapter{hc: providers.NewHTTPClient(), name: name, renameMaxTokens: true, authHeader: "api-key"}
	a.urlFor = func(base, deployment, endpoint string) string {
		if endpoint == "models" && apiVersion != "" { // listing is resource-level, not per deployment
			return base + "/openai/models?api-version=" + url.QueryEscape(apiVersion)
		}
		if apiVersion == "" {
			return base + "/openai/v1/" + endpoint
		}
		return base + "/openai/deployments/" + url.PathEscape(deployment) + "/" + endpoint + "?api-version=" + url.QueryEscape(apiVersion)
	}
	a.noResponses = apiVersion != "" // the Responses API lives under /openai/v1 only (served via chat completions otherwise)
	return a
}

func (a *Adapter) Name() string { return a.name }

// usesCompletionTokens: newer OpenAI models (gpt-5 family, o-series) reject `max_tokens` and want
// `max_completion_tokens`. Callers (and SDKs) still send max_tokens, so we translate.
func usesCompletionTokens(model string) bool {
	return strings.HasPrefix(model, "gpt-5") || strings.HasPrefix(model, "o1") ||
		strings.HasPrefix(model, "o3") || strings.HasPrefix(model, "o4")
}

// newRequest builds the upstream HTTP request. For streams it also forces
// stream_options.include_usage=true so the final chunk carries token usage (we bill from it).
func (a *Adapter) newRequest(ctx context.Context, call providers.ChatCall, stream bool) (*http.Request, error) {
	model := call.Route.ProviderModelID
	var edits map[string]json.RawMessage
	if a.renameMaxTokens && usesCompletionTokens(model) && call.Req.Has("max_tokens") && !call.Req.Has("max_completion_tokens") {
		edits = map[string]json.RawMessage{"max_completion_tokens": call.Req.Raw["max_tokens"], "max_tokens": nil}
	}
	if stream {
		so := map[string]json.RawMessage{}
		_ = json.Unmarshal(call.Req.Raw["stream_options"], &so) // keep caller's other options; ignore junk
		if so == nil {
			so = map[string]json.RawMessage{}
		}
		so["include_usage"] = json.RawMessage("true")
		b, _ := json.Marshal(so)
		if edits == nil {
			edits = map[string]json.RawMessage{}
		}
		edits["stream_options"] = b
	}
	return a.buildRequest(ctx, "chat/completions", model, call.Req.BodyWith(model, edits), call.Cred, call.RequestID, stream)
}

// buildRequest creates a POST to one endpoint of the provider with auth and standard headers.
func (a *Adapter) buildRequest(ctx context.Context, endpoint, model string, body []byte, cred providers.Credential, requestID string, stream bool) (*http.Request, error) {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = a.baseURL
	}
	if base == "" { // e.g. Azure with no endpoint configured: OUR configuration is incomplete
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindAuth, Message: "no endpoint configured for this provider (set <PROVIDER>_BASE_URL)"}
	}
	target := base + a.prefix + "/" + endpoint
	if a.urlFor != nil {
		target = a.urlFor(base, model, endpoint)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	if a.authHeader != "" {
		req.Header.Set(a.authHeader, cred.APIKey)
	} else {
		req.Header.Set("Authorization", "Bearer "+cred.APIKey)
	}
	req.Header.Set("Content-Type", "application/json")
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	if requestID != "" {
		req.Header.Set("X-Client-Request-Id", requestID) // lets us correlate with provider logs
	}
	return req, nil
}

// postJSON sends a request and returns the open response for 200s; any other outcome is a classified error.
func (a *Adapter) postJSON(ctx context.Context, endpoint, model string, body []byte, cred providers.Credential, requestID string, stream bool) (*http.Response, error) {
	req, err := a.buildRequest(ctx, endpoint, model, body, cred, requestID, stream)
	if err != nil {
		return nil, err
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, a.transportError(ctx, err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, a.statusError(resp, b)
	}
	return resp, nil
}

func (a *Adapter) Chat(ctx context.Context, call providers.ChatCall) (*providers.ChatResult, error) {
	req, err := a.newRequest(ctx, call, false)
	if err != nil {
		return nil, err
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, a.transportError(ctx, err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return nil, a.transportError(ctx, err)
	}
	providerReqID := resp.Header.Get("x-request-id")

	if resp.StatusCode != http.StatusOK {
		return nil, a.statusError(resp, respBody)
	}
	if code, msg, isErr := chat.BodyError(respBody); isErr { // an error delivered with HTTP 200
		if code < 400 || code > 599 {
			code = http.StatusBadGateway
		}
		return nil, providers.NewStatusError(a.name, code, "", msg, "")
	}
	usage, err := chat.ParseUsage(respBody)
	if err != nil {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindServer, Status: resp.StatusCode,
			Message: "provider returned an unreadable response: " + err.Error(), Cause: err}
	}
	return &providers.ChatResult{Body: respBody, Usage: usage, ProviderRequestID: providerReqID}, nil
}

func (a *Adapter) transportError(ctx context.Context, err error) *providers.Error {
	return providers.TransportError(ctx, a.name, err)
}

func (a *Adapter) statusError(resp *http.Response, body []byte) *providers.Error {
	var parsed struct {
		Error struct {
			Message string `json:"message"`
			Code    any    `json:"code"`
		} `json:"error"`
	}
	var msg, code string
	if json.Unmarshal(body, &parsed) == nil {
		msg = parsed.Error.Message
		code, _ = parsed.Error.Code.(string)
	}
	return providers.NewStatusError(a.name, resp.StatusCode, resp.Header.Get("Retry-After"), msg, code)
}

func (a *Adapter) SupportsEmbeddings() bool { return !a.noEmbeddings }

// Embeddings serves POST /v1/embeddings (the model id is replaced; everything else passes through).
func (a *Adapter) Embeddings(ctx context.Context, call providers.EmbeddingsCall) (*providers.EmbeddingsResult, error) {
	if a.noEmbeddings {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindServer, Message: "this provider has no embeddings API"}
	}
	model := call.Route.ProviderModelID
	resp, err := a.postJSON(ctx, "embeddings", model, call.Req.Body(model), call.Cred, call.RequestID, false)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, rerr := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if rerr != nil {
		return nil, a.transportError(ctx, rerr)
	}
	if code, msg, isErr := chat.BodyError(body); isErr {
		if code < 400 || code > 599 {
			code = http.StatusBadGateway
		}
		return nil, providers.NewStatusError(a.name, code, "", msg, "")
	}
	usage, uerr := chat.ParseUsage(body)
	if uerr != nil {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindServer, Status: 200,
			Message: "provider returned an unreadable response: " + uerr.Error(), Cause: uerr}
	}
	return &providers.EmbeddingsResult{Body: body, Usage: usage, ProviderRequestID: resp.Header.Get("x-request-id")}, nil
}

// ValidateKey checks a key with a free "list models" call: 200 = working key; 401/403 = rejected.
func (a *Adapter) ValidateKey(ctx context.Context, cred providers.Credential) error {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = a.baseURL
	}
	if base == "" {
		return &providers.Error{Provider: a.name, Kind: providers.KindBadRequest, Message: "no endpoint configured for this provider"}
	}
	target := base + a.prefix + "/models"
	if a.urlFor != nil {
		target = a.urlFor(base, "", "models")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return &providers.Error{Provider: a.name, Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	if a.authHeader != "" {
		req.Header.Set(a.authHeader, cred.APIKey)
	} else {
		req.Header.Set("Authorization", "Bearer "+cred.APIKey)
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return a.transportError(ctx, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return a.statusError(resp, body)
	}
	return nil
}
