package trace

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func hdr(kv ...string) http.Header {
	h := http.Header{}
	for i := 0; i+1 < len(kv); i += 2 {
		h.Set(kv[i], kv[i+1])
	}
	return h
}

func TestTraceparentIsContinued(t *testing.T) {
	tr := FromRequest(hdr("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"), nil)
	if tr.ID != "4bf92f3577b34da6a3ce929d0e0e4736" || tr.ParentID != "00f067aa0ba902b7" {
		t.Fatalf("%+v", tr)
	}
	if got := tr.Traceparent(); got != "00-4bf92f3577b34da6a3ce929d0e0e4736-"+tr.RootID+"-01" || len(tr.RootID) != 16 {
		t.Fatalf("the response continues the same trace from our root span: %s", got)
	}
}

func TestInvalidTraceparentIsIgnored(t *testing.T) {
	for _, bad := range []string{"", "garbage", "00-00000000000000000000000000000000-00f067aa0ba902b7-01", "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
		"ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01X", "00-short-00f067aa0ba902b7-01"} {
		tr := FromRequest(hdr("traceparent", bad), nil)
		if tr.ParentID != "" || len(tr.ID) != 32 {
			t.Errorf("%q: %+v", bad, tr)
		}
	}
	if tr := FromRequest(hdr("traceparent", "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01"), nil); tr.ID != "4bf92f3577b34da6a3ce929d0e0e4736" {
		t.Fatal("upper-case hex is accepted (normalised)")
	}
}

func TestTenantTraceIDIsKeptOrHashed(t *testing.T) {
	good := "0af7651916cd43dd8448eb211c80319c"
	if tr := FromRequest(hdr("X-Gateway-Trace-Id", good), nil); tr.ID != good || tr.TenantID != "" {
		t.Fatalf("a valid 32-hex id is used as is: %+v", tr)
	}
	tr := FromRequest(hdr("X-Gateway-Trace-Id", "order-12345"), nil)
	id, _ := Normalize("order-12345")
	if tr.ID != id || tr.TenantID != "order-12345" || len(tr.ID) != 32 {
		t.Fatalf("any other id is hashed to 32 hex and kept as tenant.trace_id: %+v", tr)
	}
	if again := FromRequest(hdr("X-Gateway-Trace-Id", "order-12345"), nil); again.ID != tr.ID {
		t.Fatal("the same caller id always maps to the same trace")
	}
	for _, bad := range []string{"has space", "semi;colon", strings.Repeat("a", 65), "new\nline", "<script>"} {
		if tr := FromRequest(hdr("X-Gateway-Trace-Id", bad), nil); tr.TenantID != "" || len(tr.ID) != 32 {
			t.Errorf("%q must be ignored: %+v", bad, tr)
		}
	}
	// traceparent wins when both are sent
	both := FromRequest(hdr("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "X-Gateway-Trace-Id", "order-1"), nil)
	if both.ID != "4bf92f3577b34da6a3ce929d0e0e4736" || both.TenantID != "order-1" {
		t.Fatalf("%+v", both)
	}
}

func TestSessionIDIsSanitised(t *testing.T) {
	if FromRequest(hdr("X-Gateway-Session-Id", "agent-run-42"), nil).Session != "agent-run-42" {
		t.Fatal("session kept")
	}
	for _, bad := range []string{"has space", "tab\there", strings.Repeat("s", 129), "é"} {
		if s := FromRequest(hdr("X-Gateway-Session-Id", bad), nil).Session; s != "" {
			t.Errorf("%q must be dropped: %q", bad, s)
		}
	}
}

func TestSpansNestAndTimeCorrectly(t *testing.T) {
	now := time.Date(2026, 11, 15, 10, 0, 0, 0, time.UTC)
	tr := FromRequest(nil, func() time.Time { return now })
	a := tr.Start("auth.key_lookup", "", "cache", "hit")
	now = now.Add(3 * time.Millisecond)
	a.End("ok", "result", "valid")
	att := tr.Start("provider.attempt", "")
	now = now.Add(120 * time.Millisecond)
	att.End("error", "outcome", "server_error")
	tr.Event("guardrails.input", "ok", "stub", "true")
	sp := tr.Spans()
	if len(sp) != 3 {
		t.Fatalf("%d", len(sp))
	}
	if sp[0].Name != "auth.key_lookup" || sp[0].DurUS != 3000 || sp[0].ParentID != tr.RootID || sp[0].Attrs["cache"] != "hit" || sp[0].Attrs["result"] != "valid" || sp[0].Status != "ok" {
		t.Fatalf("%+v", sp[0])
	}
	if sp[1].DurUS != 120000 || sp[1].Status != "error" {
		t.Fatalf("%+v", sp[1])
	}
	if sp[2].DurUS != 0 || sp[2].Attrs["stub"] != "true" || len(sp[0].SpanID) != 16 || sp[0].SpanID == sp[1].SpanID {
		t.Fatalf("%+v", sp[2])
	}
	child := tr.Start("provider.stream", att.ID)
	child.End("ok")
	if got := tr.Spans(); got[3].ParentID != att.ID {
		t.Fatal("explicit parents are honoured")
	}
}

func TestNilTraceIsHarmless(t *testing.T) {
	var tr *Trace
	a := tr.Start("x", "")
	a.End("ok")
	tr.Event("y", "")
	if tr.Spans() != nil || tr.Traceparent() != "" {
		t.Fatal("nil trace records nothing")
	}
	if From(t.Context()) != nil {
		t.Fatal("no trace in a plain context")
	}
}

func TestSpanCountIsBounded(t *testing.T) {
	tr := FromRequest(nil, nil)
	for i := 0; i < 500; i++ {
		tr.Event("loop", "")
	}
	if len(tr.Spans()) != 64 {
		t.Fatalf("%d", len(tr.Spans()))
	}
}

func TestSamplingIsDeterministicAndRoughlyProportional(t *testing.T) {
	if !Sampled("00000000000000000000000000000000", 1) || Sampled("ffffffffffffffffffffffffffffffff", 0) {
		t.Fatal("0 and 1 are absolute")
	}
	kept := 0
	for i := 0; i < 4000; i++ {
		id := randHex(16)
		a := Sampled(id, 0.25)
		if a != Sampled(id, 0.25) {
			t.Fatal("the same trace id always gets the same decision")
		}
		if a {
			kept++
		}
	}
	if kept < 800 || kept > 1200 {
		t.Fatalf("25%% of 4000 traces: kept %d", kept)
	}
}
