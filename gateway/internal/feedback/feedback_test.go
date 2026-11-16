package feedback

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

const id = "req_0123456789abcdef01234567"

func owners(t *testing.T) (*Owners, *miniredis.Miniredis) {
	mr := miniredis.RunT(t)
	return &Owners{RDB: redis.NewClient(&redis.Options{Addr: mr.Addr()})}, mr
}

func TestLookupFromRedis(t *testing.T) {
	o, _ := owners(t)
	ctx := context.Background()
	if err := o.Remember(ctx, id, "org-a", "proj-a", "gpt-5-mini"); err != nil {
		t.Fatal(err)
	}
	if p, found, err := o.Lookup(ctx, "org-a", id); err != nil || !found || p.Project != "proj-a" || p.Model != "gpt-5-mini" {
		t.Fatal(p, found, err)
	}
	if _, found, err := o.Lookup(ctx, "org-b", id); err != nil || found {
		t.Fatal("another org's request is simply not found")
	}
	if _, found, err := o.Lookup(ctx, "org-a", "req_ffffffffffffffffffffffff"); err != nil || found {
		t.Fatal("unknown without ClickHouse: not found")
	}
}

func TestEmitRecordsOnlySuccessfulRequestsWithATTL(t *testing.T) {
	o, mr := owners(t)
	o.Emit(reqlog.Record{RequestID: id, OrgID: "org-a", ProjectID: "p", Model: "gpt-5-mini", Status: 200})
	o.Emit(reqlog.Record{RequestID: "req_eeeeeeeeeeeeeeeeeeeeeeee", OrgID: "org-a", ProjectID: "p", Status: 502})
	deadline := time.Now().Add(2 * time.Second)
	for !mr.Exists(ownerKey(id)) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if v, _ := mr.Get(ownerKey(id)); v != "org-a|p|gpt-5-mini" || mr.TTL(ownerKey(id)) != OwnerTTL {
		t.Fatalf("owner entry %q ttl %v", v, mr.TTL(ownerKey(id)))
	}
	time.Sleep(50 * time.Millisecond)
	if mr.Exists(ownerKey("req_eeeeeeeeeeeeeeeeeeeeeeee")) {
		t.Fatal("failed requests are not rateable")
	}
}

func TestClickHouseFallbackIsOrgScopedAndParameterised(t *testing.T) {
	var sql, org, rid string
	ch := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b := make([]byte, 1000)
		n, _ := r.Body.Read(b)
		sql, org, rid = string(b[:n]), r.URL.Query().Get("param_org"), r.URL.Query().Get("param_id")
		if r.URL.Query().Get("readonly") != "2" {
			t.Error("read-only")
		}
		if org == "11111111-1111-1111-1111-111111111111" {
			w.Write([]byte("22222222-2222-2222-2222-222222222222\tgpt-5-mini\n"))
		}
	}))
	defer ch.Close()
	o, _ := owners(t)
	o.CHURL = ch.URL
	p, found, err := o.Lookup(context.Background(), "11111111-1111-1111-1111-111111111111", id)
	if err != nil || !found || p.Project != "22222222-2222-2222-2222-222222222222" || p.Model != "gpt-5-mini" {
		t.Fatal(p, found, err)
	}
	if !strings.Contains(sql, "org_id = {org:UUID}") || !strings.Contains(sql, "request_id = {id:String}") || rid != id {
		t.Fatalf("typed parameters, never string-built SQL: %s", sql)
	}
	if _, found, err := o.Lookup(context.Background(), "33333333-3333-3333-3333-333333333333", id); err != nil || found {
		t.Fatal("no row: not found")
	}
}

func TestUnavailableWhenNothingCanBeChecked(t *testing.T) {
	o, mr := owners(t)
	mr.Close()
	if _, _, err := o.Lookup(context.Background(), "org", id); err != ErrUnavailable {
		t.Fatal("Redis down and no ClickHouse:", err)
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("Code: 60. DB::Exception: Table does not exist")) // HTTP 200 with an error body
	}))
	defer bad.Close()
	o.CHURL = bad.URL
	if _, _, err := o.Lookup(context.Background(), "org", id); err != ErrUnavailable {
		t.Fatal("ClickHouse error body:", err)
	}
}
