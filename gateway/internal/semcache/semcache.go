// Package semcache talks to the semantic cache in Supabase (module 3.4, functions from migration 22) with the service key.
// A namespace is everything that must match before two prompts may share an answer; only the last user message is
// compared by meaning (its embedding).
package semcache

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Namespace selects the ONE slice of the cache a lookup may read.
type Namespace struct {
	OrgID, ProjectID string
	Model            string // "<api>:<model>" so a chat answer is never served to the Messages API
	ContextHash      string // hash of everything but the last user message (system prompt, earlier turns, parameters)
}

// Hit is a stored answer.
type Hit struct {
	Similarity       float64         `json:"similarity"`
	Response         json.RawMessage `json:"response"`
	Provider         string          `json:"provider"`
	PromptTokens     int             `json:"prompt_tokens"`
	CompletionTokens int             `json:"completion_tokens"`
	CostUSD          float64         `json:"cost_usd"`
	CreatedAt        time.Time       `json:"created_at"`
}

// Entry is what Put stores.
type Entry struct {
	PromptHash       string
	Response         []byte
	Provider         string
	PromptTokens     int
	CompletionTokens int
	CostUSD          float64
	TTL              time.Duration
}

type Store struct {
	URL, ServiceKey string
	HC              *http.Client
}

// VectorText renders a vector as pgvector's text input: [0.1,-0.2,...].
func VectorText(v []float32) string {
	var b strings.Builder
	b.Grow(len(v) * 12)
	b.WriteByte('[')
	for i, x := range v {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.FormatFloat(float64(x), 'g', -1, 32))
	}
	b.WriteByte(']')
	return b.String()
}

// Lookup returns the best entry at or above threshold, or nil.
func (s *Store) Lookup(ctx context.Context, ns Namespace, vec []float32, threshold float64) (*Hit, error) {
	var rows []Hit
	err := s.rpc(ctx, "semantic_lookup", map[string]any{
		"p_org": ns.OrgID, "p_project": ns.ProjectID, "p_model": ns.Model, "p_system_hash": ns.ContextHash,
		"p_embedding": VectorText(vec), "p_threshold": threshold,
	}, &rows)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

// Put stores (or refreshes) an answer.
func (s *Store) Put(ctx context.Context, ns Namespace, vec []float32, e Entry) error {
	if !json.Valid(e.Response) {
		return fmt.Errorf("semcache: response is not JSON")
	}
	return s.rpc(ctx, "semantic_store", map[string]any{
		"p_org": ns.OrgID, "p_project": ns.ProjectID, "p_model": ns.Model, "p_system_hash": ns.ContextHash, "p_prompt_hash": e.PromptHash,
		"p_embedding": VectorText(vec), "p_response": json.RawMessage(e.Response), "p_provider": e.Provider,
		"p_prompt_tokens": e.PromptTokens, "p_completion_tokens": e.CompletionTokens, "p_cost_usd": e.CostUSD,
		"p_ttl_seconds": int(e.TTL / time.Second),
	}, nil)
}

func (s *Store) rpc(ctx context.Context, fn string, payload any, out any) error {
	b, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(s.URL, "/")+"/rest/v1/rpc/"+fn, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("apikey", s.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+s.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	hc := s.HC
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("semcache %s: %d %.200s", fn, resp.StatusCode, raw)
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}
