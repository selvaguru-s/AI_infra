package server

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

func TestStatusJSONIsPublicCachedAndHandlesMissingSnapshots(t *testing.T) {
	calls := 0
	body := `{"overall":"operational","providers":[]}`
	var fail bool
	statusCache.body = nil
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		d.Status = func(context.Context) ([]byte, error) {
			calls++
			if fail {
				return nil, errors.New("redis down")
			}
			return []byte(body), nil
		}
	})
	// no Authorization header at all: the status endpoint is public
	rec := call(e.h, "GET", "/status.json", "", nil, "")
	if rec.Code != 200 || rec.Body.String() != body || rec.Header().Get("Access-Control-Allow-Origin") != "*" || !strings.Contains(rec.Header().Get("Cache-Control"), "max-age") ||
		rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("%d %s %v", rec.Code, rec.Body, rec.Header())
	}
	for i := 0; i < 20; i++ {
		call(e.h, "GET", "/status.json", "", nil, "")
	}
	if calls != 1 {
		t.Fatalf("20 more requests are served from the 5 s in-memory cache: %d Redis reads", calls)
	}
	// Redis fails: the last good snapshot keeps being served
	*e.now = e.now.Add(10 * time.Second)
	fail = true
	if rec := call(e.h, "GET", "/status.json", "", nil, ""); rec.Code != 200 || rec.Body.String() != body {
		t.Fatalf("serve the last known snapshot while the store is down: %d %s", rec.Code, rec.Body)
	}
	// nothing published yet and nothing cached: an honest 503
	statusCache.body = nil
	rec = call(e.h, "GET", "/status.json", "", nil, "")
	if rec.Code != 503 || !strings.Contains(rec.Body.String(), `"overall":"unknown"`) {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	statusCache.body = nil
}

func TestStatusEndpointExistsOnlyWhenConfigured(t *testing.T) {
	e := newBudgetEnv(t, bkey(nil), nil) // Deps.Status is nil
	if rec := call(e.h, "GET", "/status.json", "", nil, ""); rec.Code == 200 {
		t.Fatalf("%d", rec.Code)
	}
	_ = keystore.KeyInfo{}
}
