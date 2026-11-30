// Package openai is the adapter for OpenAI (and OpenAI-compatible providers): chat completions,
// embeddings and the Responses API.
package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const maxRespBytes = 32 << 20

// Adapter speaks the OpenAI chat-completions protocol. In production it serves Azure (NewAzure, NewAzureNamed) and customers' own models on
// self-hosted vLLM servers (NewSelfHost).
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
	// finalPrice: the route's price is what the customer pays (an own model's quoted price), so the platform markup is not added on top
	finalPrice bool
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

// NewSelfHost: a self-hosted OpenAI-compatible server (vLLM), used ONLY for customers' own (private) models; the public catalog stays
// Azure-only. The endpoint is the platform credential's base URL (SELFHOST_<ID>_BASE_URL, e.g. http://gpu1:8000); the key is sent as
// "Authorization: Bearer <key>" to <base>/v1/chat/completions. The model field is the name vLLM serves (the base model or a --lora-modules name),
// which is the route's provider_model_id. vLLM takes max_tokens as it is, and its embeddings and Responses APIs are not used (the Responses API
// is served through chat completions).
func NewSelfHost(name string) *Adapter {
	return &Adapter{hc: providers.NewHTTPClient(), name: name, prefix: "/v1", noEmbeddings: true, noResponses: true, finalPrice: true}
}

// FinalPrice reports that this provider's route prices are the customer's final prices (no markup on top): a customer's own model is sold at
// the price on their accepted quote.
func (a *Adapter) FinalPrice() bool { return a.finalPrice }

func (a *Adapter) Name() string { return a.name }

// usesCompletionTokens: newer OpenAI models (gpt-5 and later, o-series) reject `max_tokens` and want
// `max_completion_tokens`. Callers (and SDKs) still send max_tokens, so we translate. The rule is by family number, not a
// fixed list, so a new model such as gpt-6-sol needs no code change. gpt-4.x, gpt-4o and partner models keep max_tokens.
func usesCompletionTokens(model string) bool {
	switch {
	case strings.HasPrefix(model, "gpt-"):
		n := leadingInt(model[len("gpt-"):])
		return n >= 5 && n < 30 // gpt-35-turbo is Azure's spelling of GPT-3.5
	case strings.HasPrefix(model, "o"):
		return leadingInt(model[1:]) >= 1 // o1, o3, o4-mini, ... ("o" alone or "omni..." has no digit)
	}
	return false
}

// leadingInt returns the number the string starts with, or -1 when it does not start with a digit.
func leadingInt(s string) int {
	n, i := 0, 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' && i < 6 {
		n = n*10 + int(s[i]-'0')
		i++
	}
	if i == 0 {
		return -1
	}
	return n
}

// newRequest builds the upstream HTTP request. For streams it also forces
// stream_options.include_usage=true so the final chunk carries token usage (we bill from it).
func (a *Adapter) newRequest(ctx context.Context, call providers.ChatCall, stream bool) (*http.Request, error) {
	return a.newRequestWith(ctx, call, stream, nil)
}

// newRequestWith is newRequest plus extra body fields to set (used by the reasoning_effort retry).
func (a *Adapter) newRequestWith(ctx context.Context, call providers.ChatCall, stream bool, extra map[string]json.RawMessage) (*http.Request, error) {
	model := call.Route.ProviderModelID
	edits := map[string]json.RawMessage{}
	for k, v := range extra {
		edits[k] = v
	}
	if a.renameMaxTokens && usesCompletionTokens(model) && call.Req.Has("max_tokens") && !call.Req.Has("max_completion_tokens") {
		edits["max_completion_tokens"], edits["max_tokens"] = call.Req.Raw["max_tokens"], nil
	}
	if stream {
		so := map[string]json.RawMessage{}
		_ = json.Unmarshal(call.Req.Raw["stream_options"], &so) // keep caller's other options; ignore junk
		if so == nil {
			so = map[string]json.RawMessage{}
		}
		so["include_usage"] = json.RawMessage("true")
		b, _ := json.Marshal(so)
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

// effortNone is the body edit for the retry below.
var effortNone = map[string]json.RawMessage{"reasoning_effort": json.RawMessage(`"none"`)}

// needsEffortNone: some Azure reasoning models (gpt-6-sol) refuse function tools on chat completions while reasoning is on
// ("Function tools with reasoning_effort are not supported ... set reasoning_effort to 'none'"). When the caller did not choose
// an effort (Anthropic /v1/messages clients cannot), the call is retried once with reasoning off, instead of failing for sure.
// Only that exact refusal triggers it, so models that accept tools with reasoning (gpt-5) are never touched.
func needsEffortNone(err error, call providers.ChatCall) bool {
	var pe *providers.Error
	return errors.As(err, &pe) && pe.Status == http.StatusBadRequest && !call.Req.Has("reasoning_effort") && !call.Req.Has("reasoning") &&
		strings.Contains(pe.Message, "Function tools with reasoning_effort are not supported")
}

func (a *Adapter) Chat(ctx context.Context, call providers.ChatCall) (*providers.ChatResult, error) {
	res, err := a.chatOnce(ctx, call, nil)
	if err != nil && needsEffortNone(err, call) {
		return a.chatOnce(ctx, call, effortNone)
	}
	return res, err
}

func (a *Adapter) chatOnce(ctx context.Context, call providers.ChatCall, extra map[string]json.RawMessage) (*providers.ChatResult, error) {
	req, err := a.newRequestWith(ctx, call, false, extra)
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
	providers.NoteFilterBody(ctx, respBody)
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
	e := providers.NewStatusError(a.name, resp.StatusCode, resp.Header.Get("Retry-After"), msg, code)
	if code == "content_filter" { // Azure refused the prompt: keep which categories fired
		e.Filter = providers.FilterErrorCategories(body)
	}
	return e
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
