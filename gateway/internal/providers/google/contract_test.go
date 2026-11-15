package google

import (
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/providers/contract"
)

func TestContractGoogle(t *testing.T) {
	contract.Run(t, contract.Case{Name: "google", APIKey: "AIza-google-secret",
		New:      func() providers.Provider { return New() },
		Upstream: contract.Gemini{}})
}
