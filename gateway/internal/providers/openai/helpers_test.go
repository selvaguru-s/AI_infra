package openai

import "github.com/selva/ai-gateway/gateway/internal/providers"

// New is a test-only plain OpenAI-protocol adapter (bearer key, /v1 paths). No production code builds it: the gateway
// serves Azure only. It keeps the protocol-level tests (parsing, streaming, errors) independent of Azure's URL scheme.
func New() *Adapter {
	return &Adapter{hc: providers.NewHTTPClient(), name: "openai", baseURL: "https://api.openai.com",
		prefix: "/v1", renameMaxTokens: true}
}
