package openai

import (
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/providers/contract"
)

func TestContractOpenAI(t *testing.T) {
	contract.Run(t, contract.Case{Name: "openai", APIKey: "sk-openai-secret",
		New:      func() providers.Provider { return New() },
		Upstream: contract.OpenAICompat{Path: "/v1/chat/completions", ModelsPath: "/v1/models"}})
}

// DeepSeek: OpenAI protocol under a different path, and its own name for cached tokens.
func TestContractDeepSeek(t *testing.T) {
	contract.Run(t, contract.Case{Name: "deepseek", APIKey: "sk-deepseek-secret",
		New:      func() providers.Provider { return NewDeepSeek() },
		Upstream: contract.OpenAICompat{Path: "/chat/completions", ModelsPath: "/models", DeepSeekUsage: true}})
}

// Azure OpenAI, newer "v1" API: /openai/v1/..., deployment name in the model field, api-key header.
func TestContractAzureV1(t *testing.T) {
	contract.Run(t, contract.Case{Name: "azure-openai", APIKey: "azure-secret-key",
		New:      func() providers.Provider { return NewAzure("") },
		Upstream: contract.OpenAICompat{Path: "/openai/v1/chat/completions", ModelsPath: "/openai/v1/models", APIKeyHeader: "api-key"}})
}

// Azure OpenAI, classic API: deployment in the URL path and a required api-version query.
func TestContractAzureClassic(t *testing.T) {
	contract.Run(t, contract.Case{Name: "azure-openai", APIKey: "azure-secret-key",
		New: func() providers.Provider { return NewAzure("2024-10-21") },
		Upstream: contract.OpenAICompat{Path: "/openai/deployments/model-x/chat/completions", ModelsPath: "/openai/models", APIKeyHeader: "api-key",
			RequireQuery: "api-version=2024-10-21"}})
}
