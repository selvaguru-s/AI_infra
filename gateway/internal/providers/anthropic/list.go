package anthropic

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// ListModels lists the models the key can use: GET /v1/models?limit=1000, following has_more / last_id. Token limits are filled in when
// the provider reports them (max_input_tokens, max_tokens).
func (a *Adapter) ListModels(ctx context.Context, cred providers.Credential) (providers.ModelList, error) {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	var l providers.ModelList
	after := ""
	for page := 0; page < providers.MaxListPages; page++ {
		target := base + "/v1/models?limit=1000"
		if after != "" {
			target += "&after_id=" + url.QueryEscape(after)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if err != nil {
			return providers.ModelList{}, &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
		}
		req.Header.Set("x-api-key", cred.APIKey)
		req.Header.Set("anthropic-version", defaultVersion)
		resp, err := a.hc.Do(req)
		if err != nil {
			return providers.ModelList{}, providers.TransportError(ctx, "anthropic", err)
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			var e struct {
				Error struct{ Type, Message string } `json:"error"`
			}
			_ = json.Unmarshal(body, &e)
			return providers.ModelList{}, providers.NewStatusError("anthropic", resp.StatusCode, resp.Header.Get("Retry-After"), e.Error.Message, e.Error.Type)
		}
		var out struct {
			Data []struct {
				ID             string `json:"id"`
				MaxInputTokens int    `json:"max_input_tokens"`
				MaxTokens      int    `json:"max_tokens"`
			} `json:"data"`
			HasMore bool   `json:"has_more"`
			LastID  string `json:"last_id"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return providers.ModelList{}, &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable model list", Cause: err}
		}
		for _, m := range out.Data {
			if m.ID != "" {
				l.Models = append(l.Models, providers.ProviderModel{ID: m.ID, ContextLength: m.MaxInputTokens, MaxOutput: m.MaxTokens})
			}
		}
		if !out.HasMore || out.LastID == "" || out.LastID == after {
			return l, nil
		}
		after = out.LastID
	}
	l.Notes = append(l.Notes, "The provider's model list is longer than we read; some models may be missing from this check.")
	return l, nil
}
