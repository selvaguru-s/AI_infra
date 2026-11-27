package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The two wire styles must not mix: Azure routes want the api-key header, the self-hosted vLLM routes want a Bearer key.
func TestAuthStylesDoNotMix(t *testing.T) {
	body := `{"model":"m","messages":[{"role":"user","content":"hi"}]}`
	do := func(path string, h map[string]string) int {
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		for k, v := range h {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		chatHandler(w, r)
		return w.Code
	}
	if c := do("/v1/chat/completions", map[string]string{"Authorization": "Bearer k"}); c != 200 {
		t.Errorf("vLLM route with a Bearer key: %d", c)
	}
	for name, h := range map[string]map[string]string{"api-key header": {"api-key": "k"}, "no key": {}, "empty bearer": {"Authorization": "Bearer "}, "both": {"Authorization": "Bearer k", "api-key": "k"}} {
		if c := do("/v1/chat/completions", h); c != 401 {
			t.Errorf("vLLM route with %s must be refused, got %d", name, c)
		}
	}
	if c := do("/openai/v1/chat/completions", map[string]string{"api-key": "k"}); c != 200 {
		t.Errorf("Azure route with api-key: %d", c)
	}
	if c := do("/openai/v1/chat/completions", map[string]string{"Authorization": "Bearer k"}); c != 401 {
		t.Errorf("Azure route with a Bearer key must be refused, got %d", c)
	}
}
