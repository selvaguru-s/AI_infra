package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// snapResolver uses a REAL catalog snapshot, so tenant scoping and aliases are the catalog's own logic.
type snapResolver struct{ s *catalog.Snapshot }

func (r snapResolver) Resolve(org, name string) (*catalog.Model, bool) { return r.s.Resolve(org, name) }
func (r snapResolver) List(org string) []*catalog.Model                { return r.s.ModelsFor(org) }

// oneKey authenticates goodKey as the given key info.
type oneKey struct{ info keystore.KeyInfo }

func (o oneKey) Lookup(_ context.Context, hash string) (*keystore.KeyInfo, error) {
	if hash == keystore.HashKey(goodKey) {
		k := o.info
		return &k, nil
	}
	return nil, keystore.ErrNotFound
}

const catalogJSON = `[
 {"id":"1","public_name":"claude-sonnet-5-5","display_name":"Claude Sonnet 5.5","enabled":true,"created_at":"2023-11-14T22:13:20+00:00","context_length":200000,"max_output_tokens":64000,
  "capabilities":{"chat":true,"tools":true,"vision":true},"model_aliases":[{"alias":"claude-sonnet-5.5"}],
  "model_routes":[{"provider":"anthropic","provider_model_id":"SECRET-PROVIDER-ID","priority":1,"input_price":3,"output_price":15,"enabled":true}]},
 {"id":"2","public_name":"gpt-5","display_name":"GPT-5","enabled":true,"created_at":"2023-11-14T22:13:20+00:00","context_length":400000,"capabilities":{"chat":true},"model_routes":[{"provider":"azure-openai","provider_model_id":"d","priority":1,"input_price":1,"output_price":2,"enabled":true}]},
 {"id":"3","public_name":"gpt-5-mini","display_name":"GPT-5 mini","enabled":true,"created_at":"2023-11-14T22:13:20+00:00","context_length":400000,"capabilities":{"chat":true},"model_routes":[{"provider":"azure-openai","provider_model_id":"d","priority":1,"input_price":1,"output_price":2,"enabled":true}]},
 {"id":"4","public_name":"text-embedding-3-small","display_name":"Embedding","enabled":true,"created_at":"2023-11-14T22:13:20+00:00","context_length":8191,"capabilities":{"embeddings":true},"model_routes":[{"provider":"azure-openai","provider_model_id":"d","priority":1,"input_price":1,"output_price":2,"enabled":true}]},
 {"id":"5","public_name":"org/a-private-v1","display_name":"A private","owner_org_id":"org-1","enabled":true,"context_length":8000,"capabilities":{"chat":true},"model_routes":[{"provider":"azure-openai","provider_model_id":"d","priority":1,"input_price":1,"output_price":2,"enabled":true}]},
 {"id":"6","public_name":"org/zzz-private-v1","display_name":"Z private","owner_org_id":"org-other","enabled":true,"context_length":8000,"capabilities":{"chat":true},"model_routes":[{"provider":"azure-openai","provider_model_id":"d","priority":1,"input_price":1,"output_price":2,"enabled":true}]},
 {"id":"7","public_name":"no-route-model","display_name":"No route","enabled":true,"context_length":8000,"capabilities":{"chat":true}}
]`

func listHandler(t *testing.T, allowed []string) http.Handler {
	t.Helper()
	var rows []catalog.Model
	if err := json.Unmarshal([]byte(catalogJSON), &rows); err != nil {
		t.Fatal(err)
	}
	return New(Deps{Keys: oneKey{keystore.KeyInfo{ID: "k", OrgID: "org-1", ProjectID: "p", Prefix: "gw_live_0123", AllowedModels: allowed}},
		Models: snapResolver{catalog.Build(rows, time.Now())}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
}

func get(h http.Handler, path string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	req.Header.Set("Authorization", "Bearer "+goodKey)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func idsOf(t *testing.T, rec *httptest.ResponseRecorder) []string {
	t.Helper()
	var body struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("bad body: %s", rec.Body)
	}
	var out []string
	for _, d := range body.Data {
		out = append(out, d.ID)
	}
	return out
}

func TestListModelsOpenAIShape(t *testing.T) {
	rec := get(listHandler(t, nil), "/v1/models", nil)
	if rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	got := strings.Join(idsOf(t, rec), ",")
	if got != "claude-sonnet-5-5,gpt-5,gpt-5-mini,org/a-private-v1,text-embedding-3-small" {
		t.Fatalf("public models + this org's own, sorted, never another org's: %s", got)
	}
	var body struct {
		Object string
		Data   []map[string]any
	}
	json.Unmarshal(rec.Body.Bytes(), &body)
	m := body.Data[0]
	if body.Object != "list" || m["object"] != "model" || m["created"] != float64(1_700_000_000) || m["owned_by"] != "gateway" || m["context_length"] != float64(200000) || m["max_output_tokens"] != float64(64000) {
		t.Fatalf("model object: %v", m)
	}
	if caps := m["capabilities"].([]any); len(caps) != 3 || caps[0] != "chat" || caps[1] != "tools" || caps[2] != "vision" {
		t.Errorf("capabilities: %v", caps)
	}
	if strings.Contains(rec.Body.String(), "SECRET-PROVIDER-ID") || strings.Contains(rec.Body.String(), "price") || strings.Contains(rec.Body.String(), "anthropic") {
		t.Fatalf("provider routes/prices (our costs) must never be listed: %s", rec.Body)
	}
	for _, d := range body.Data {
		if d["id"] == "org/a-private-v1" && d["owned_by"] != "organization" {
			t.Error("tenant-owned models are marked organization")
		}
	}
}

func TestListModelsAllowlist(t *testing.T) {
	for allowed, want := range map[string]string{
		"gpt-5":                           "gpt-5",
		"gpt-5*":                          "gpt-5,gpt-5-mini",
		"claude-*,text-embedding-3-small": "claude-sonnet-5-5,text-embedding-3-small",
		"*":                               "claude-sonnet-5-5,gpt-5,gpt-5-mini,org/a-private-v1,text-embedding-3-small",
		"nothing-matches":                 "",
	} {
		rec := get(listHandler(t, strings.Split(allowed, ",")), "/v1/models", nil)
		if got := strings.Join(idsOf(t, rec), ","); got != want {
			t.Errorf("allowlist %q: got %q want %q", allowed, got, want)
		}
	}
}

func TestModelAllowedUnit(t *testing.T) {
	cases := []struct {
		p    []string
		name string
		want bool
	}{
		{nil, "x", true}, {[]string{}, "x", true}, {[]string{"x"}, "x", true}, {[]string{"x"}, "y", false},
		{[]string{"claude-*"}, "claude-haiku-5-5", true}, {[]string{"claude-*"}, "gpt-5", false}, {[]string{"*"}, "anything", true},
		{[]string{"a", "b*"}, "bc", true}, {[]string{"gpt-5"}, "gpt-5-mini", false},
	}
	for _, c := range cases {
		if modelAllowed(c.p, c.name) != c.want {
			t.Errorf("%v %q", c.p, c.name)
		}
	}
}

func TestListModelsAnthropicShapeAndPagination(t *testing.T) {
	h := listHandler(t, nil)
	hdr := map[string]string{"anthropic-version": "2023-06-01"}
	var page struct {
		Data []struct {
			Type, ID, DisplayName string `json:"-"`
		}
		HasMore bool   `json:"has_more"`
		FirstID string `json:"first_id"`
		LastID  string `json:"last_id"`
	}
	rec := get(h, "/v1/models?limit=2", hdr)
	raw := rec.Body.String()
	json.Unmarshal(rec.Body.Bytes(), &page)
	if rec.Code != 200 || len(idsOf(t, rec)) != 2 || !page.HasMore || page.FirstID != "claude-sonnet-5-5" || page.LastID != "gpt-5" {
		t.Fatalf("page 1: %s", raw)
	}
	var first map[string]any
	var all struct{ Data []map[string]any }
	json.Unmarshal(rec.Body.Bytes(), &all)
	first = all.Data[0]
	if first["type"] != "model" || first["display_name"] != "Claude Sonnet 5.5" || first["created_at"] != "2023-11-14T22:13:20Z" {
		t.Fatalf("Anthropic model object: %v", first)
	}
	rec = get(h, "/v1/models?limit=2&after_id=gpt-5", hdr)
	json.Unmarshal(rec.Body.Bytes(), &page)
	if got := strings.Join(idsOf(t, rec), ","); got != "gpt-5-mini,org/a-private-v1" || !page.HasMore {
		t.Fatalf("page 2: %s", rec.Body)
	}
	rec = get(h, "/v1/models?limit=2&after_id=org/a-private-v1", hdr)
	json.Unmarshal(rec.Body.Bytes(), &page)
	if got := strings.Join(idsOf(t, rec), ","); got != "text-embedding-3-small" || page.HasMore {
		t.Fatalf("last page: %s", rec.Body)
	}
	rec = get(h, "/v1/models?before_id=gpt-5-mini", hdr)
	if got := strings.Join(idsOf(t, rec), ","); got != "claude-sonnet-5-5,gpt-5" {
		t.Fatalf("before_id: %s", got)
	}
	if rec := get(h, "/v1/models?limit=0", hdr); rec.Code != 400 {
		t.Errorf("limit 0 must be rejected, got %d", rec.Code)
	}
	if rec := get(h, "/v1/models?limit=abc", hdr); rec.Code != 400 {
		t.Errorf("bad limit must be rejected, got %d", rec.Code)
	}
	empty := get(listHandler(t, []string{"nope"}), "/v1/models", hdr)
	if !strings.Contains(empty.Body.String(), `"first_id":null`) || !strings.Contains(empty.Body.String(), `"has_more":false`) {
		t.Errorf("empty page: %s", empty.Body)
	}
}

func TestGetModel(t *testing.T) {
	h := listHandler(t, []string{"claude-*", "org/*"})
	rec := get(h, "/v1/models/claude-sonnet-5-5", nil)
	var m map[string]any
	json.Unmarshal(rec.Body.Bytes(), &m)
	if rec.Code != 200 || m["id"] != "claude-sonnet-5-5" || m["object"] != "model" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	// alias resolves to the canonical model
	rec = get(h, "/v1/models/claude-sonnet-5.5", nil)
	json.Unmarshal(rec.Body.Bytes(), &m)
	if rec.Code != 200 || m["id"] != "claude-sonnet-5-5" {
		t.Fatalf("alias: %d %s", rec.Code, rec.Body)
	}
	// ids with slashes (tenant models), Anthropic shape by header
	rec = get(h, "/v1/models/org/a-private-v1", map[string]string{"anthropic-version": "2023-06-01"})
	json.Unmarshal(rec.Body.Bytes(), &m)
	if rec.Code != 200 || m["id"] != "org/a-private-v1" || m["type"] != "model" {
		t.Fatalf("slash id: %d %s", rec.Code, rec.Body)
	}
	for name, path := range map[string]string{"not allowed by the key": "/v1/models/gpt-5", "unknown": "/v1/models/nope", "another org's model": "/v1/models/org/zzz-private-v1"} {
		rec := get(h, path, nil)
		var e struct{ Error struct{ Code string } }
		json.Unmarshal(rec.Body.Bytes(), &e)
		if rec.Code != 404 || e.Error.Code != "model_not_found" {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
	// Anthropic-shaped 404 on /v1/models is OpenAI-shaped (only /v1/messages* paths use the Anthropic error shape)
}

func TestModelsEndpointsNeedAuth(t *testing.T) {
	req := httptest.NewRequest("GET", "/v1/models", nil)
	rec := httptest.NewRecorder()
	listHandler(t, nil).ServeHTTP(rec, req)
	if rec.Code != 401 {
		t.Fatalf("got %d", rec.Code)
	}
}
