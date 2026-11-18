package alerts

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func payload() Payload {
	fired := time.Date(2026, 11, 14, 10, 0, 0, 0, time.UTC)
	return Payload{Event: "fired", OrgID: org, RuleName: "Error rate", Alert: Alert{ID: "a1", RuleID: "r1", Type: "error_rate", Severity: "critical", Title: "Error rate 15.0%", Details: json.RawMessage(`{"requests":200,"server_errors":30}`), FiredAt: fired}}
}

func TestWebhookIsSignedAndCarriesTheAlert(t *testing.T) {
	var gotBody []byte
	var hdr http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotBody, _ = io.ReadAll(r.Body)
		hdr = r.Header.Clone()
	}))
	defer srv.Close()
	n := &Notifier{AllowPrivate: true, Now: func() time.Time { return time.Unix(1_800_000_000, 0) }}
	if err := n.Send(context.Background(), Channel{Type: "webhook", Target: srv.URL, Secret: "s3cret"}, payload()); err != nil {
		t.Fatal(err)
	}
	if hdr.Get("X-Gateway-Signature") != Sign("s3cret", 1_800_000_000, gotBody) || hdr.Get("X-Gateway-Timestamp") != "1800000000" || hdr.Get("X-Gateway-Event") != "fired" {
		t.Fatalf("%v", hdr)
	}
	if Sign("other", 1_800_000_000, gotBody) == hdr.Get("X-Gateway-Signature") || Sign("s3cret", 1_800_000_001, gotBody) == hdr.Get("X-Gateway-Signature") {
		t.Fatal("the signature binds secret, timestamp and body")
	}
	var m map[string]any
	if err := json.Unmarshal(gotBody, &m); err != nil {
		t.Fatal(err)
	}
	a := m["alert"].(map[string]any)
	if m["event"] != "fired" || m["org_id"] != org || a["severity"] != "critical" || a["title"] != "Error rate 15.0%" || a["details"].(map[string]any)["requests"] != float64(200) || m["rule"].(map[string]any)["name"] != "Error rate" {
		t.Fatalf("%s", gotBody)
	}
}

func TestReceiverStatusDecidesWhetherToRetry(t *testing.T) {
	n := &Notifier{AllowPrivate: true}
	for status, permanent := range map[int]bool{500: false, 502: false, 503: false, 429: false, 408: false, 400: true, 401: true, 404: true, 302: true} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if status == 302 {
				w.Header().Set("Location", "http://127.0.0.1:1/elsewhere")
			}
			w.WriteHeader(status)
		}))
		err := n.Send(context.Background(), Channel{Type: "webhook", Target: srv.URL, Secret: "x"}, payload())
		srv.Close()
		var se *SendError
		if !errors.As(err, &se) || se.Permanent != permanent {
			t.Errorf("status %d: %v (permanent want %v)", status, err, permanent)
		}
	}
}

func TestSSRFProtection(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("an internal address must never be contacted") }))
	defer srv.Close()
	strict := &Notifier{}
	for name, target := range map[string]string{"loopback over http": srv.URL, "plain http": "http://example.com/x", "credentials": "https://user:pw@example.com/x", "no host": "https:///x", "not a url": "::::"} {
		err := strict.Send(context.Background(), Channel{Type: "webhook", Target: target, Secret: "x"}, payload())
		var se *SendError
		if !errors.As(err, &se) || !se.Permanent {
			t.Errorf("%s: must be refused permanently: %v", name, err)
		}
	}
	// https to a loopback address: the DIAL is refused (checked on the resolved address, not just the URL text)
	tls := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("must not be reached") }))
	defer tls.Close()
	err := strict.Send(context.Background(), Channel{Type: "webhook", Target: tls.URL, Secret: "x"}, payload())
	if err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Fatalf("loopback target refused at dial time: %v", err)
	}
	for ip, want := range map[string]bool{"127.0.0.1": true, "10.1.2.3": true, "192.168.1.1": true, "172.16.0.9": true, "169.254.169.254": true, "100.64.0.1": true, "::1": true, "fe80::1": true, "0.0.0.0": true,
		"::ffff:10.0.0.1": true, "8.8.8.8": false, "2606:4700:4700::1111": false} {
		if got := blockedIP(netip.MustParseAddr(ip)); got != want {
			t.Errorf("%s: blocked=%v want %v", ip, got, want)
		}
	}
}

func TestSlackMessageAndHostRule(t *testing.T) {
	var body map[string]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { json.NewDecoder(r.Body).Decode(&body) }))
	defer srv.Close()
	n := &Notifier{AllowPrivate: true, DashboardURL: "https://app.example.com"}
	if err := n.Send(context.Background(), Channel{Type: "slack", Target: srv.URL}, payload()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body["text"], "CRITICAL: Error rate 15.0%") || !strings.Contains(body["text"], "server_errors: 30") || !strings.Contains(body["text"], "https://app.example.com/alerts") {
		t.Fatalf("%q", body["text"])
	}
	p := payload()
	p.Event = "resolved"
	n.Send(context.Background(), Channel{Type: "slack", Target: srv.URL}, p)
	if !strings.Contains(body["text"], "RESOLVED") {
		t.Fatalf("%q", body["text"])
	}
	if err := (&Notifier{}).Send(context.Background(), Channel{Type: "slack", Target: "https://evil.example.com/hook"}, payload()); err == nil || !strings.Contains(err.Error(), "hooks.slack.com") {
		t.Fatalf("Slack channels only talk to hooks.slack.com: %v", err)
	}
}

// ---------------------------------------------------------------- email against a tiny fake SMTP server

type fakeSMTP struct {
	ln   net.Listener
	mu   sync.Mutex
	msgs []string
	from string
	to   []string
}

func newFakeSMTP(t *testing.T) *fakeSMTP {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &fakeSMTP{ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serve(c)
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return s
}

func (s *fakeSMTP) serve(c net.Conn) {
	defer c.Close()
	rd := bufio.NewReader(c)
	w := func(l string) { io.WriteString(c, l+"\r\n") }
	w("220 fake ESMTP")
	for {
		line, err := rd.ReadString('\n')
		if err != nil {
			return
		}
		cmd := strings.ToUpper(strings.TrimSpace(line))
		switch {
		case strings.HasPrefix(cmd, "EHLO"), strings.HasPrefix(cmd, "HELO"):
			w("250 fake")
		case strings.HasPrefix(cmd, "MAIL FROM"):
			s.mu.Lock()
			s.from = strings.TrimSpace(line)
			s.mu.Unlock()
			w("250 ok")
		case strings.HasPrefix(cmd, "RCPT TO"):
			s.mu.Lock()
			s.to = append(s.to, strings.TrimSpace(line))
			s.mu.Unlock()
			w("250 ok")
		case cmd == "DATA":
			w("354 go")
			var sb strings.Builder
			for {
				l, err := rd.ReadString('\n')
				if err != nil || l == ".\r\n" {
					break
				}
				sb.WriteString(l)
			}
			s.mu.Lock()
			s.msgs = append(s.msgs, sb.String())
			s.mu.Unlock()
			w("250 queued")
		case cmd == "QUIT":
			w("221 bye")
			return
		default:
			w("250 ok")
		}
	}
}

func TestEmailIsSentThroughSMTPAndGuardsAgainstHeaderInjection(t *testing.T) {
	srv := newFakeSMTP(t)
	n := &Notifier{SMTP: SMTPConfig{Addr: srv.ln.Addr().String(), From: "alerts@gateway.test"}, DashboardURL: "https://app.example.com"}
	if err := n.Send(context.Background(), Channel{Type: "email", Target: "oncall@example.com"}, payload()); err != nil {
		t.Fatal(err)
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if len(srv.msgs) != 1 || !strings.Contains(srv.from, "alerts@gateway.test") || !strings.Contains(srv.to[0], "oncall@example.com") {
		t.Fatalf("%v %v %v", srv.msgs, srv.from, srv.to)
	}
	m := srv.msgs[0]
	if !strings.Contains(m, "Subject: [AI Gateway] 🚨 CRITICAL: Error rate 15.0%") || !strings.Contains(m, "server_errors: 30") || !strings.Contains(m, "https://app.example.com/alerts") {
		t.Fatalf("%s", m)
	}
	for _, bad := range []string{"a@b.com\r\nBcc: evil@x.com", "a@b.com,evil@x.com", "<a@b.com>"} {
		err := n.Send(context.Background(), Channel{Type: "email", Target: bad}, payload())
		var se *SendError
		if !errors.As(err, &se) || !se.Permanent {
			t.Errorf("%q must be refused", bad)
		}
	}
	if len(srv.msgs) != 1 {
		t.Fatal("nothing was sent for the bad addresses")
	}
}

func TestEmailWithoutServerConfigIsNotConfiguredNotAnError(t *testing.T) {
	err := (&Notifier{}).Send(context.Background(), Channel{Type: "email", Target: "a@b.com"}, payload())
	if !errors.Is(err, ErrNotConfigured) {
		t.Fatal(err)
	}
	if err := (&Notifier{}).Send(context.Background(), Channel{Type: "pagerduty"}, payload()); err == nil {
		t.Fatal("unknown channel types fail")
	}
}

var _ = strconv.Itoa

// module 3.14b-2: the suggestion rule's query against Supabase (service key, filters, scope) and its answer
func TestPostgRESTNewSuggestionsAsksForNewCheaperOnesAboveTheThreshold(t *testing.T) {
	var gotPath, gotKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotKey = r.URL.RequestURI(), r.Header.Get("apikey")
		fmt.Fprint(w, `[{"savings_usd": 42.5}, {"savings_usd": 12}]`)
	}))
	defer srv.Close()
	p := &PostgREST{URL: srv.URL, ServiceKey: "svc"}
	n, top, err := p.NewSuggestions(context.Background(), "org-1", "proj-1", 10)
	if err != nil || n != 2 || top != 42.5 || gotKey != "svc" {
		t.Fatalf("%d %v %v key=%s", n, top, err, gotKey)
	}
	for _, want := range []string{"status=eq.new", "kind=eq.cheaper", "org_id=eq.org-1", "project_id=eq.proj-1", "savings_usd=gte.10", "order=savings_usd.desc"} {
		if !strings.Contains(gotPath, want) {
			t.Fatalf("query %s lacks %s", gotPath, want)
		}
	}
	if _, _, err := p.NewSuggestions(context.Background(), "org-1", "", 0); err != nil || strings.Contains(gotPath, "project_id") {
		t.Fatalf("an org-wide rule does not filter by project: %s %v", gotPath, err)
	}
}
