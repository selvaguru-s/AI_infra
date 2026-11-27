package catalog

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Source fetches every enabled catalog row.
type Source interface {
	FetchAll(ctx context.Context) ([]Model, error)
}

const selectCols = "id,public_name,owner_org_id,display_name,family,capabilities,kind,context_length,max_output_tokens,fallback_model,released,enabled,created_at," +
	"model_aliases(alias,enabled)," +
	"model_routes(provider,provider_model_id,priority,input_price,output_price,cached_input_price,region,trains_on_data,enabled,verified_at)"

const pageSize = 500

// SupabaseSource reads models (with aliases and routes embedded) through PostgREST using the
// server-side secret key, which can read model_routes (tenants cannot).
type SupabaseSource struct {
	baseURL, secret string
	hc              *http.Client
}

func NewSupabaseSource(baseURL, secretKey string) *SupabaseSource {
	return &SupabaseSource{baseURL: strings.TrimRight(baseURL, "/"), secret: secretKey, hc: &http.Client{Timeout: 10 * time.Second}}
}

func (s *SupabaseSource) FetchAll(ctx context.Context) ([]Model, error) {
	var all []Model
	for offset := 0; ; offset += pageSize {
		q := url.Values{}
		q.Set("select", selectCols)
		q.Set("enabled", "eq.true")
		q.Set("order", "id")
		q.Set("limit", strconv.Itoa(pageSize))
		q.Set("offset", strconv.Itoa(offset))
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.baseURL+"/rest/v1/models?"+q.Encode(), nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("apikey", s.secret)
		req.Header.Set("Accept", "application/json")
		resp, err := s.hc.Do(req)
		if err != nil {
			return nil, err
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("supabase returned %d: %.200s", resp.StatusCode, body)
		}
		var page []Model
		if err := json.Unmarshal(body, &page); err != nil {
			return nil, fmt.Errorf("decode catalog page: %w", err)
		}
		all = append(all, page...)
		if len(page) < pageSize {
			off, err := s.disabledProviders(ctx)
			if err != nil {
				return nil, err
			}
			return DropDisabledProviders(all, off), nil
		}
	}
}

// disabledProviders lists the providers an admin switched off (providers table, catalog admin). Their routes are not served.
func (s *SupabaseSource) disabledProviders(ctx context.Context) (map[string]bool, error) {
	ids, err := s.providerIDs(ctx, "enabled", "eq.false")
	if err != nil {
		return nil, err
	}
	off := make(map[string]bool, len(ids))
	for _, id := range ids {
		off[id] = true
	}
	return off, nil
}

// AzureProviders lists the ids of providers served by the Azure adapter (providers.adapter = 'azure'), enabled or not:
// a switched-off resource stays registered (its routes are dropped by DropDisabledProviders) so switching it on needs no restart.
func (s *SupabaseSource) AzureProviders(ctx context.Context) ([]string, error) {
	return s.providerIDs(ctx, "adapter", "eq.azure")
}

// SelfHostProviders lists the ids of self-hosted (vLLM) providers (providers.adapter = 'selfhost'), enabled or not, like AzureProviders.
func (s *SupabaseSource) SelfHostProviders(ctx context.Context) ([]string, error) {
	return s.providerIDs(ctx, "adapter", "eq.selfhost")
}

// providerIDs returns the ids of providers whose column `col` matches the PostgREST filter.
func (s *SupabaseSource) providerIDs(ctx context.Context, col, filter string) ([]string, error) {
	q := url.Values{}
	q.Set("select", "id")
	q.Set(col, filter)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.baseURL+"/rest/v1/providers?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("apikey", s.secret)
	req.Header.Set("Accept", "application/json")
	resp, err := s.hc.Do(req)
	if err != nil {
		return nil, err
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("supabase returned %d for providers: %.200s", resp.StatusCode, body)
	}
	var rows []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, fmt.Errorf("decode providers: %w", err)
	}
	ids := make([]string, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	return ids, nil
}

// DropDisabledProviders removes the routes of switched-off providers from every model (a model with no route left simply cannot be served).
func DropDisabledProviders(models []Model, off map[string]bool) []Model {
	if len(off) == 0 {
		return models
	}
	for i := range models {
		kept := make([]Route, 0, len(models[i].RawRoutes))
		for _, r := range models[i].RawRoutes {
			if !off[r.Provider] {
				kept = append(kept, r)
			}
		}
		models[i].RawRoutes = kept
	}
	return models
}
