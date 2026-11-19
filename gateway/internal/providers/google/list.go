package google

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// ListModels lists the Gemini models that can generate text: GET /v1beta/models?pageSize=1000, following nextPageToken. Names come as
// "models/gemini-2.5-pro"; the prefix is removed. Embedding-only and other models (no generateContent) are left out.
func (a *Adapter) ListModels(ctx context.Context, cred providers.Credential) (providers.ModelList, error) {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	var l providers.ModelList
	token := ""
	for page := 0; page < providers.MaxListPages; page++ {
		target := base + "/v1beta/models?pageSize=1000"
		if token != "" {
			target += "&pageToken=" + url.QueryEscape(token)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if err != nil {
			return providers.ModelList{}, &providers.Error{Provider: "google", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
		}
		req.Header.Set("x-goog-api-key", cred.APIKey)
		resp, err := a.hc.Do(req)
		if err != nil {
			return providers.ModelList{}, providers.TransportError(ctx, "google", err)
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return providers.ModelList{}, statusError(resp.StatusCode, resp.Header.Get("Retry-After"), body)
		}
		var out struct {
			Models []struct {
				Name             string   `json:"name"`
				InputTokenLimit  int      `json:"inputTokenLimit"`
				OutputTokenLimit int      `json:"outputTokenLimit"`
				Methods          []string `json:"supportedGenerationMethods"`
			} `json:"models"`
			NextPageToken string `json:"nextPageToken"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return providers.ModelList{}, &providers.Error{Provider: "google", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable model list", Cause: err}
		}
		for _, m := range out.Models {
			can := len(m.Methods) == 0 // no methods listed: keep it
			for _, x := range m.Methods {
				if x == "generateContent" {
					can = true
				}
			}
			if id := strings.TrimPrefix(m.Name, "models/"); id != "" && can {
				l.Models = append(l.Models, providers.ProviderModel{ID: id, ContextLength: m.InputTokenLimit, MaxOutput: m.OutputTokenLimit})
			}
		}
		if out.NextPageToken == "" || out.NextPageToken == token {
			return l, nil
		}
		token = out.NextPageToken
	}
	l.Notes = append(l.Notes, "The provider's model list is longer than we read; some models may be missing from this check.")
	return l, nil
}
