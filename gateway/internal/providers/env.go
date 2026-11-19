package providers

import (
	"context"
	"os"
	"strings"
)

// EnvCredentials reads platform provider keys from the environment:
// <PROVIDER>_API_KEY and optional <PROVIDER>_BASE_URL (e.g. OPENAI_API_KEY, OPENAI_BASE_URL), plus <PROVIDER>_REGION (BEDROCK_REGION).
type EnvCredentials struct{ env func(string) string }

func NewEnvCredentials() *EnvCredentials { return &EnvCredentials{env: os.Getenv} }

func (e *EnvCredentials) Get(_ context.Context, _, _, provider string) (Credential, bool) {
	p := strings.ToUpper(strings.ReplaceAll(provider, "-", "_"))
	key := e.env(p + "_API_KEY")
	if key == "" {
		return Credential{}, false
	}
	return Credential{APIKey: key, BaseURL: e.env(p + "_BASE_URL"), Region: e.env(p + "_REGION")}, true
}

// EndpointOverride returns <PROVIDER>_BASE_URL if set (used for mock servers and regional endpoints).
func (e *EnvCredentials) EndpointOverride(provider string) (string, bool) {
	p := strings.ToUpper(strings.ReplaceAll(provider, "-", "_"))
	if u := e.env(p + "_BASE_URL"); u != "" {
		return u, true
	}
	return "", false
}
