package providers

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// A server that closes the first connection(s) it accepts without answering, like Azure did in R1, then behaves.
func closingServer(t *testing.T, closeFirst int32) (*httptest.Server, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var conns, served atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if conns.Add(1) <= closeFirst {
			if c, _, err := w.(http.Hijacker).Hijack(); err == nil {
				c.Close() // no response bytes at all: the client sees EOF
			}
			return
		}
		served.Add(1)
		b, _ := io.ReadAll(r.Body)
		w.Write(b) // echo the body so a replayed body is checked
	}))
	t.Cleanup(srv.Close)
	return srv, &conns, &served
}

func post(t *testing.T, c *http.Client, url, body string) (string, error) {
	t.Helper()
	req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, url, strings.NewReader(body))
	resp, err := c.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return string(b), nil
}

func TestFreshConnectionEOFIsRetriedOnce(t *testing.T) {
	srv, conns, served := closingServer(t, 1)
	got, err := post(t, NewHTTPClient(), srv.URL, `{"hello":"world"}`)
	if err != nil || got != `{"hello":"world"}` {
		t.Fatalf("the retry should succeed with the body replayed: got %q err %v", got, err)
	}
	if conns.Load() != 2 || served.Load() != 1 {
		t.Fatalf("want 2 attempts and 1 served request, got attempts=%d served=%d", conns.Load(), served.Load())
	}
}

func TestFreshConnectionEOFIsRetriedOnlyOnce(t *testing.T) {
	srv, conns, _ := closingServer(t, 100)
	if _, err := post(t, NewHTTPClient(), srv.URL, "x"); err == nil {
		t.Fatal("a server that always closes must still fail")
	}
	if conns.Load() != 2 {
		t.Fatalf("want exactly 2 attempts (one retry), got %d", conns.Load())
	}
}

// closeFirstListener drops the first accepted connections at once, which a TLS client sees as EOF during the handshake: the R1 failure
// (no connection obtained, no request byte sent).
type closeFirstListener struct {
	net.Listener
	left  atomic.Int32
	drops atomic.Int32
}

func (l *closeFirstListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err == nil && l.left.Add(-1) >= 0 {
			l.drops.Add(1)
			c.Close()
			continue
		}
		return c, err
	}
}

func TestEOFDuringTLSSetupIsRetried(t *testing.T) {
	var served atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		served.Add(1)
		b, _ := io.ReadAll(r.Body)
		w.Write(b)
	}))
	l := &closeFirstListener{Listener: srv.Listener}
	l.left.Store(1)
	srv.Listener = l
	srv.StartTLS()
	defer srv.Close()
	c := &http.Client{Transport: &freshConnRetry{base: srv.Client().Transport}}
	got, err := post(t, c, srv.URL, "payload")
	if err != nil || got != "payload" || l.drops.Load() != 1 || served.Load() != 1 {
		t.Fatalf("one dropped handshake should be retried: got=%q err=%v drops=%d served=%d", got, err, l.drops.Load(), served.Load())
	}
	// four dropped handshakes in a row are still retried (nothing was sent); the fifth attempt is the last
	l.left.Store(4)
	c.CloseIdleConnections()
	if got, err := post(t, c, srv.URL, "payload"); err != nil || got != "payload" {
		t.Fatalf("four dropped handshakes should still succeed on the fifth attempt: got=%q err=%v", got, err)
	}
	l.drops.Store(0)
	l.left.Store(100)
	c.CloseIdleConnections() // the first call left a warm connection; the next call must open a new one
	if _, err := post(t, c, srv.URL, "payload"); err == nil {
		t.Fatal("expected an error after the single retry also fails")
	}
	if l.drops.Load() != 5 { // exactly 5 attempts, then the error reaches the caller
		t.Fatalf("want exactly 5 attempts for a connection that never sets up, drops=%d", l.drops.Load())
	}
}

func TestHTTPErrorsAreNotRetried(t *testing.T) {
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { n.Add(1); w.WriteHeader(http.StatusBadGateway) }))
	defer srv.Close()
	post(t, NewHTTPClient(), srv.URL, "x")
	if n.Load() != 1 {
		t.Fatalf("an HTTP 502 must not be retried by the transport, got %d calls", n.Load())
	}
}

func TestClosedBeforeResponse(t *testing.T) {
	if !closedBeforeResponse(io.EOF) || closedBeforeResponse(io.ErrUnexpectedEOF) || closedBeforeResponse(context.DeadlineExceeded) || closedBeforeResponse(nil) {
		t.Fatal("only a bare EOF or a reset counts")
	}
}
