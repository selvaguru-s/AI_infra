package bedrock

import (
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/providers/contract"
)

func TestContractBedrock(t *testing.T) {
	contract.Run(t, contract.Case{Name: "bedrock", APIKey: "ABSK-bedrock-secret",
		New:      func() providers.Provider { return New() },
		Upstream: contract.Bedrock{}})
}
