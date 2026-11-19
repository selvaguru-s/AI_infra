package openai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// ListModels lists the models the key can use: GET {base}/models -> {"data":[{"id":...}]}. The list has ids only (no context sizes, no prices).
func (a *Adapter) ListModels(ctx context.Context, cred providers.Credential) (providers.ModelList, error) {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = a.baseURL
	}
	if base == "" {
		return providers.ModelList{}, &providers.Error{Provider: a.name, Kind: providers.KindBadRequest, Message: "no endpoint configured for this provider"}
	}
	target := base + a.prefix + "/models"
	if a.urlFor != nil {
		target = a.urlFor(base, "", "models")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return providers.ModelList{}, &providers.Error{Provider: a.name, Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	if a.authHeader != "" {
		req.Header.Set(a.authHeader, cred.APIKey)
	} else {
		req.Header.Set("Authorization", "Bearer "+cred.APIKey)
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return providers.ModelList{}, a.transportError(ctx, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != http.StatusOK {
		return providers.ModelList{}, a.statusError(resp, body)
	}
	var out struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return providers.ModelList{}, &providers.Error{Provider: a.name, Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable model list", Cause: err}
	}
	var l providers.ModelList
	for _, m := range out.Data {
		if m.ID != "" {
			l.Models = append(l.Models, providers.ProviderModel{ID: m.ID})
		}
	}
	return l, nil
}
