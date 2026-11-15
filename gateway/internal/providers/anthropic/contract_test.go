package anthropic

import (
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/providers/contract"
)

func TestContractAnthropic(t *testing.T) {
	contract.Run(t, contract.Case{Name: "anthropic", APIKey: "sk-ant-secret",
		New:      func() providers.Provider { return New() },
		Upstream: contract.Anthropic{}})
}
