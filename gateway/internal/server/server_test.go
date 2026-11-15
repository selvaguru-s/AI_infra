package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

const (
	goodKey    = "gw_live_0123456789abcdef0123456789abcdef0123456789abcdef"
	revokedKey = "gw_live_1123456789abcdef0123456789abcdef0123456789abcdef"
	expiredKey = "gw_test_2123456789abcdef0123456789abcdef0123456789abcdef"
	downKey    = "gw_live_3123456789abcdef0123456789abcdef0123456789abcdef"
)

type fakeStore struct{ calls int }

func (f *fakeStore) Lookup(ctx context.Context, hash string) (*keystore.KeyInfo, error) {
	f.calls++
	past := time.Now().Add(-time.Hour)
	switch hash {
	case keystore.HashKey(goodKey):
		return &keystore.KeyInfo{ID: "k1", OrgID: "org-1", ProjectID: "proj-1", Prefix: "gw_live_0123", Name: "main", Environment: "live"}, nil
	case keystore.HashKey(revokedKey):
		return &keystore.KeyInfo{ID: "k2", RevokedAt: &past}, nil
	case keystore.HashKey(expiredKey):
		return &keystore.KeyInfo{ID: "k3", ExpiresAt: &past}, nil
	case keystore.HashKey(downKey):
		return nil, keystore.ErrUnavailable
	}
	return nil, keystore.ErrNotFound
}

func newHandler() (http.Handler, *fakeStore) {
	fs := &fakeStore{}
	return New(Deps{Keys: fs, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}), fs
}

func do(h http.Handler, method, path string, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHealthzNeedsNoAuthAndHasRequestID(t *testing.T) {
	h, _ := newHandler()
	rec := do(h, "GET", "/healthz", nil)
	if rec.Code != 200 || rec.Header().Get("x-request-id") == "" {
		t.Fatalf("healthz: %d %v", rec.Code, rec.Header())
	}
}

func TestValidKeyBothHeaderStyles(t *testing.T) {
	h, _ := newHandler()
	for name, hdr := range map[string]map[string]string{
		"openai bearer":    {"Authorization": "Bearer " + goodKey},
		"bearer lowercase": {"Authorization": "bearer " + goodKey},
		"anthropic header": {"x-api-key": goodKey, "anthropic-version": "2023-06-01"},
		"both, bearer bad": {"Authorization": "Bearer nope", "x-api-key": goodKey},
	} {
		rec := do(h, "GET", "/v1/whoami", hdr)
		if name == "both, bearer bad" { // a present-but-invalid Bearer is an error; we do not guess
			if rec.Code != 401 {
				t.Errorf("%s: want 401, got %d", name, rec.Code)
			}
			continue
		}
		if rec.Code != 200 {
			t.Fatalf("%s: status %d body %s", name, rec.Code, rec.Body)
		}
		var body map[string]any
		json.Unmarshal(rec.Body.Bytes(), &body)
		rid := rec.Header().Get("x-request-id")
		if body["org_id"] != "org-1" || body["project_id"] != "proj-1" || !strings.HasPrefix(rid, "req_") || body["request_id"] != rid {
			t.Fatalf("%s: bad body/headers: %v %v", name, body, rec.Header())
		}
		if rec.Header().Get("request-id") != rid {
			t.Errorf("%s: missing request-id alias header", name)
		}
	}
}

func TestTenantComesOnlyFromKey(t *testing.T) {
	h, _ := newHandler()
	rec := do(h, "GET", "/v1/whoami?org_id=evil&project_id=evil", map[string]string{
		"Authorization": "Bearer " + goodKey, "X-Org-Id": "evil", "OpenAI-Organization": "evil", "X-Project-Id": "evil"})
	var body map[string]any
	json.Unmarshal(rec.Body.Bytes(), &body)
	if body["org_id"] != "org-1" || body["project_id"] != "proj-1" {
		t.Fatalf("tenant leaked from request: %v", body)
	}
}

func TestRejections(t *testing.T) {
	h, fs := newHandler()
	cases := []struct {
		name string
		hdr  map[string]string
		want string
	}{
		{"missing", nil, "Missing API key"},
		{"junk (not our format)", map[string]string{"Authorization": "Bearer sk-abc"}, "Invalid API key"},
		{"unknown", map[string]string{"Authorization": "Bearer gw_live_ffffffffffffffffffffffffffffffffffffffffffffffff"}, "Invalid API key"},
		{"revoked", map[string]string{"x-api-key": revokedKey}, "revoked"},
		{"expired", map[string]string{"x-api-key": expiredKey}, "expired"},
	}
	for _, c := range cases {
		rec := do(h, "GET", "/v1/whoami", c.hdr)
		if rec.Code != 401 || !strings.Contains(rec.Body.String(), c.want) {
			t.Errorf("%s: got %d %s", c.name, rec.Code, rec.Body)
		}
		if rec.Header().Get("x-request-id") == "" {
			t.Errorf("%s: no request id on error response", c.name)
		}
	}
	if fs.calls != 3 { // missing + junk never reach the store
		t.Errorf("store called %d times, want 3 (unknown, revoked, expired)", fs.calls)
	}
}

func TestErrorShapePerAPI(t *testing.T) {
	h, _ := newHandler()
	var oa map[string]map[string]any
	rec := do(h, "POST", "/v1/chat/completions", nil)
	json.Unmarshal(rec.Body.Bytes(), &oa)
	if rec.Code != 401 || oa["error"]["code"] != "invalid_api_key" || oa["error"]["message"] == "" {
		t.Fatalf("openai shape wrong: %s", rec.Body)
	}
	var an map[string]any
	rec = do(h, "POST", "/v1/messages", nil)
	json.Unmarshal(rec.Body.Bytes(), &an)
	e, _ := an["error"].(map[string]any)
	if rec.Code != 401 || an["type"] != "error" || e["type"] != "authentication_error" || an["request_id"] != rec.Header().Get("x-request-id") {
		t.Fatalf("anthropic shape wrong: %s", rec.Body)
	}
}

func TestStoreOutageIs503NotAuthFailure(t *testing.T) {
	h, _ := newHandler()
	rec := do(h, "GET", "/v1/whoami", map[string]string{"x-api-key": downKey})
	if rec.Code != 503 || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("want 503 + Retry-After, got %d %v", rec.Code, rec.Header())
	}
}

func TestUnknownRouteAfterAuth(t *testing.T) {
	h, _ := newHandler()
	if rec := do(h, "GET", "/v1/nope", map[string]string{"x-api-key": goodKey}); rec.Code != 404 {
		t.Fatalf("want 404 for authed unknown route, got %d", rec.Code)
	}
	if rec := do(h, "GET", "/v1/nope", nil); rec.Code != 401 {
		t.Fatalf("unauthenticated probing must see 401, got %d", rec.Code)
	}
}

func TestPanicBecomes500WithRequestID(t *testing.T) {
	h := Chain(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { panic(errors.New("boom")) }),
		requestID, recoverer(slog.New(slog.NewTextHandler(io.Discard, nil))))
	rec := do(h, "GET", "/x", nil)
	if rec.Code != 500 || rec.Header().Get("x-request-id") == "" {
		t.Fatalf("got %d %v", rec.Code, rec.Header())
	}
}

func TestStatusWriterKeepsFlusher(t *testing.T) {
	var flushed bool
	h := Chain(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("ResponseWriter lost http.Flusher (SSE would break)")
		}
		f.Flush()
		flushed = true
	}), accessLog(slog.New(slog.NewTextHandler(io.Discard, nil)), time.Now))
	do(h, "GET", "/x", nil)
	if !flushed {
		t.Fatal("handler did not run")
	}
}
