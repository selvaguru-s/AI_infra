package openai

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/providers/contract"
)

// A self-hosted vLLM server: Bearer key, /v1 paths, the served (LoRA) model name in the model field.
func TestContractSelfHost(t *testing.T) {
	contract.Run(t, contract.Case{Name: "selfhost-gpu1", APIKey: "vllm-secret-key",
		New:      func() providers.Provider { return NewSelfHost("selfhost-gpu1") },
		Upstream: contract.OpenAICompat{Path: "/v1/chat/completions", ModelsPath: "/v1/models"}})
}

func TestSelfHostURLAuthAndBodyShape(t *testing.T) {
	var path, authz, apiKey, body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, authz, apiKey = r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("api-key")
		b, _ := io.ReadAll(r.Body)
		body = string(b)
		w.Write([]byte(okBody))
	}))
	defer srv.Close()
	c := call(t, srv.URL+"/", "support-bot-v1", `{"model":"public-name","max_tokens":9,"messages":[{"role":"user","content":"hi"}]}`)
	a := NewSelfHost("selfhost-gpu1")
	if a.Name() != "selfhost-gpu1" {
		t.Fatalf("name: %s", a.Name())
	}
	if _, err := a.Chat(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if path != "/v1/chat/completions" || authz != "Bearer sk-test" || apiKey != "" {
		t.Errorf("path=%s authorization=%q api-key=%q (vLLM takes a Bearer key, not Azure's api-key header)", path, authz, apiKey)
	}
	if !strings.Contains(body, `"model":"support-bot-v1"`) || !strings.Contains(body, `"max_tokens":9`) || strings.Contains(body, "max_completion_tokens") {
		t.Errorf("the served model name goes in the model field and max_tokens stays as it is: %s", body)
	}
	// even a name that looks like a newer OpenAI model keeps max_tokens: vLLM does not know max_completion_tokens renaming rules
	c.Route.ProviderModelID = "gpt-5-clone"
	a.Chat(context.Background(), c)
	if !strings.Contains(body, `"max_tokens":9`) || strings.Contains(body, "max_completion_tokens") {
		t.Errorf("no max_tokens renaming for self-hosted models: %s", body)
	}
}

func TestSelfHostOffersOnlyChat(t *testing.T) {
	a := NewSelfHost("selfhost-gpu1")
	if a.SupportsEmbeddings() || a.SupportsResponses() {
		t.Error("a self-hosted chat model has no embeddings and its Responses API is served through chat completions")
	}
	if _, err := a.Embeddings(context.Background(), providers.EmbeddingsCall{}); err == nil {
		t.Error("embeddings must fail cleanly")
	}
}

func TestSelfHostWithoutEndpointIsOurConfigurationError(t *testing.T) {
	_, err := NewSelfHost("selfhost-gpu1").Chat(context.Background(), call(t, "", "m", qReq))
	if pe, ok := err.(*providers.Error); !ok || pe.Kind != providers.KindAuth || !strings.Contains(pe.Message, "BASE_URL") {
		t.Fatalf("want an auth-class configuration error, got %v", err)
	}
}

func TestSelfHostValidateKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(401)
			w.Write([]byte(`{"error":{"message":"bad key"}}`))
			return
		}
		w.Write([]byte(`{"object":"list","data":[]}`))
	}))
	defer srv.Close()
	a := NewSelfHost("selfhost-gpu1")
	if err := a.ValidateKey(context.Background(), providers.Credential{APIKey: "good", BaseURL: srv.URL}); err != nil {
		t.Errorf("good key: %v", err)
	}
	if err := a.ValidateKey(context.Background(), providers.Credential{APIKey: "bad", BaseURL: srv.URL}); err == nil {
		t.Error("a rejected key must fail")
	}
}

// An own model is sold at the price on the customer's quote: only the self-hosted adapter says its route prices are final (no platform markup on top).
func TestOnlySelfHostPricesAreFinal(t *testing.T) {
	if !NewSelfHost("selfhost-gpu1").FinalPrice() || NewAzure("").FinalPrice() || NewAzureNamed("azure-eastus2", "").FinalPrice() {
		t.Error("self-hosted routes are final-priced; Azure routes carry the markup")
	}
}
