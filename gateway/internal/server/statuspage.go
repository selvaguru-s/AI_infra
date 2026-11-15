package server

import (
	"net/http"
	"sync"
	"time"
)

var statusCache struct {
	sync.Mutex
	at   time.Time
	body []byte
}

// GET /status.json is PUBLIC (no API key): platform health per provider and model, no tenant data. The snapshot is computed
// by the status worker and read from Redis; it is cached in memory for 5 s so the public endpoint can never load Redis.
func (d Deps) statusJSON(w http.ResponseWriter, r *http.Request) {
	statusCache.Lock()
	body, at := statusCache.body, statusCache.at
	if body == nil || d.Now().Sub(at) > 5*time.Second {
		if b, err := d.Status(r.Context()); err == nil {
			statusCache.body, statusCache.at, body = b, d.Now(), b
		} else if body == nil {
			body = nil
		}
	}
	statusCache.Unlock()
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Access-Control-Allow-Origin", "*") // public data: embeddable anywhere
	h.Set("Cache-Control", "public, max-age=10")
	if len(body) == 0 {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"overall":"unknown","message":"The status service has not published a snapshot yet."}`))
		return
	}
	_, _ = w.Write(body)
}
