package evals

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// An own model's quality check scores only the held-out items; a normal run scores every included item.
func TestItemsAsksForHeldOutOnlyWhenTheRunSaysSo(t *testing.T) {
	var queries []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries = append(queries, r.URL.RawQuery)
		w.Write([]byte(`[{"id":"i1","input_messages":[{"role":"user","content":"q"}]}]`))
	}))
	defer srv.Close()
	p := &PostgREST{URL: srv.URL, ServiceKey: "k", HC: srv.Client()}
	if items, err := p.Items(context.Background(), Run{DatasetID: "d1", HeldOutOnly: true}); err != nil || len(items) != 1 {
		t.Fatalf("%v %v", items, err)
	}
	if _, err := p.Items(context.Background(), Run{DatasetID: "d1"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(queries[0], "held_out=eq.true") || !strings.Contains(queries[0], "included=eq.true") {
		t.Errorf("a held-out run must filter on held_out: %s", queries[0])
	}
	if strings.Contains(queries[1], "held_out") {
		t.Errorf("a normal run scores every included item: %s", queries[1])
	}
}
