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

const selectCols = "id,public_name,owner_org_id,display_name,family,capabilities,context_length,max_output_tokens,enabled,created_at," +
	"model_aliases(alias)," +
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
			return all, nil
		}
	}
}
