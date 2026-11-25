package server

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"time"
)

// draining reports whether this instance was told to stop (SIGTERM): it finishes what it has but wants no new work.
func (d Deps) draining() bool { return d.Draining != nil && d.Draining.Load() }

// drainHeader makes every answer of a draining instance carry "Connection: close", so keep-alive clients and proxies open their next
// connection somewhere else instead of reusing this one until it is gone.
func (d Deps) drainHeader(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if d.draining() {
			w.Header().Set("Connection", "close")
		}
		next.ServeHTTP(w, r)
	})
}

// readyz answers whether a load balancer should send traffic here: 200 when every check passes and the gateway is not draining,
// 503 otherwise, with the reason per check. It never shows error details of the dependencies, only "ok" or "failing".
func (d Deps) readyz(w http.ResponseWriter, r *http.Request) {
	names := make([]string, 0, len(d.Ready))
	for n := range d.Ready {
		names = append(names, n)
	}
	sort.Strings(names)
	checks := map[string]string{}
	ready := true
	for _, n := range names {
		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		err := d.Ready[n](ctx)
		cancel()
		if err != nil {
			checks[n] = "failing"
			ready = false
			d.Log.Warn("not ready", "check", n, "err", err)
		} else {
			checks[n] = "ok"
		}
	}
	status, code := "ready", http.StatusOK
	switch {
	case d.draining():
		status, code = "draining", http.StatusServiceUnavailable
	case !ready:
		status, code = "not_ready", http.StatusServiceUnavailable
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{"status": status, "service": "gateway", "checks": checks})
}
