package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func readyzOf(t *testing.T, d Deps) (int, map[string]any, http.Header) {
	t.Helper()
	rec := httptest.NewRecorder()
	New(d).ServeHTTP(rec, httptest.NewRequest("GET", "/readyz", nil))
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("readyz must answer JSON: %v %q", err, rec.Body.String())
	}
	return rec.Code, body, rec.Header()
}

func TestReadyzIsReadyWhenEveryCheckPasses(t *testing.T) {
	ok := func(context.Context) error { return nil }
	code, body, _ := readyzOf(t, Deps{Ready: map[string]func(context.Context) error{"redis": ok, "catalog": ok}})
	checks := body["checks"].(map[string]any)
	if code != 200 || body["status"] != "ready" || checks["redis"] != "ok" || checks["catalog"] != "ok" {
		t.Fatalf("%d %v", code, body)
	}
}

func TestReadyzWithNoChecksIsReady(t *testing.T) {
	if code, body, _ := readyzOf(t, Deps{}); code != 200 || body["status"] != "ready" {
		t.Fatalf("%d %v", code, body)
	}
}

func TestReadyzSaysWhichCheckFailsAndHidesTheError(t *testing.T) {
	code, body, h := readyzOf(t, Deps{Ready: map[string]func(context.Context) error{
		"redis":   func(context.Context) error { return errors.New("dial tcp 10.0.0.5:6379: connection refused") },
		"catalog": func(context.Context) error { return nil },
	}})
	checks := body["checks"].(map[string]any)
	if code != 503 || body["status"] != "not_ready" || checks["redis"] != "failing" || checks["catalog"] != "ok" {
		t.Fatalf("%d %v", code, body)
	}
	raw, _ := json.Marshal(body)
	if strings.Contains(string(raw), "10.0.0.5") || strings.Contains(string(raw), "connection refused") || strings.Contains(string(raw), "6379") {
		t.Fatalf("an error detail leaked to the caller: %s", raw)
	}
	if h.Get("Cache-Control") != "no-store" {
		t.Fatal("readiness must not be cached")
	}
}

func TestDrainingTurnsReadyzTo503ButKeepsHealthzAlive(t *testing.T) {
	var drain atomic.Bool
	d := Deps{Draining: &drain, Ready: map[string]func(context.Context) error{"redis": func(context.Context) error { return nil }}}
	h := New(d)
	get := func(path string) (int, string) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		return rec.Code, rec.Header().Get("Connection")
	}
	if code, conn := get("/readyz"); code != 200 || conn == "close" {
		t.Fatalf("before the drain: %d %q", code, conn)
	}
	drain.Store(true)
	if code, conn := get("/readyz"); code != 503 || conn != "close" {
		t.Fatalf("draining readyz: %d %q", code, conn)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/readyz", nil))
	var body map[string]any
	json.Unmarshal(rec.Body.Bytes(), &body)
	if body["status"] != "draining" {
		t.Fatalf("%v", body)
	}
	if code, conn := get("/healthz"); code != 200 || conn != "close" {
		t.Fatalf("healthz stays 200 while draining, so an orchestrator does not kill the instance (answers ask clients to reconnect): %d %q", code, conn)
	}
}
