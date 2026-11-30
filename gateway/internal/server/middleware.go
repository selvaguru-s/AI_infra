package server

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/trace"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

type Middleware func(http.Handler) http.Handler

// Chain applies middlewares so the first listed is the outermost.
func Chain(h http.Handler, mws ...Middleware) http.Handler {
	for i := len(mws) - 1; i >= 0; i-- {
		h = mws[i](h)
	}
	return h
}

// statusWriter records the status and keeps Flush/Unwrap so streaming (SSE) keeps working.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func newRequestID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "req_" + hex.EncodeToString(b)
}

// requestID always generates our own id (client-supplied ids are not trusted into logs).
func requestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := newRequestID()
		w.Header().Set("x-request-id", id)
		w.Header().Set("request-id", id) // Anthropic SDKs read this name
		next.ServeHTTP(w, r.WithContext(gwctx.WithRequestID(r.Context(), id)))
	})
}

func recoverer(log *slog.Logger) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if v := recover(); v != nil {
					log.Error("panic", "request_id", gwctx.RequestID(r.Context()), "panic", v, "stack", string(debug.Stack()))
					writeError(w, r, http.StatusInternalServerError, kindInternal, "internal error")
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}

func accessLog(log *slog.Logger, now func() time.Time, sinks ...reqlog.Sink) Middleware {
	return accessLogT(log, now, 1, sinks...)
}

// accessLogT is accessLog plus tracing: every request gets a trace (W3C traceparent / X-Gateway-Trace-Id continue the
// caller's trace), the ids go back in response headers, and the spans of a sampled trace are attached to the log record.
// A trace is kept with probability `ratio` (decided from the trace id), and always when the request failed with a 5xx.
func accessLogT(log *slog.Logger, now func() time.Time, ratio float64, sinks ...reqlog.Sink) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := now()
			sw := &statusWriter{ResponseWriter: w}
			rec := &reqlog.Record{}
			tr := trace.FromRequest(r.Header, now)
			rec.TraceID, rec.SessionID = tr.ID, tr.Session
			w.Header().Set("traceparent", tr.Traceparent())
			w.Header().Set("x-gateway-trace-id", tr.ID)
			ctx, fnote := gwctx.WithFilterNote(withRec(r.Context(), rec))
			next.ServeHTTP(sw, r.WithContext(trace.With(ctx, tr)))
			rec.Filtered, rec.FilterDetail = fnote.Get() // what Azure's content filter did (G1)
			defer func() {                               // the request log is best effort: nothing in it may ever break a response
				if v := recover(); v != nil {
					log.Error("request log failed", "panic", v)
				}
			}()
			finishRec(sinks, rec, r, sw, start, now(), tr, ratio)
			attrs := []any{"request_id", gwctx.RequestID(r.Context()), "method", r.Method, "path", r.URL.Path,
				"status", sw.status, "duration_ms", now().Sub(start).Milliseconds()}
			if k := gwctx.Key(r.Context()); k != nil { // log only the visible prefix, never the secret
				attrs = append(attrs, "key_prefix", k.Prefix, "org_id", k.OrgID, "project_id", k.ProjectID)
			}
			log.Info("request", attrs...)
		})
	}
}

// extractKey accepts OpenAI style (Authorization: Bearer) and Anthropic style (x-api-key).
func extractKey(r *http.Request) string {
	if h := r.Header.Get("Authorization"); len(h) > 7 && strings.EqualFold(h[:7], "bearer ") {
		if k := strings.TrimSpace(h[7:]); k != "" {
			return k
		}
	}
	return strings.TrimSpace(r.Header.Get("x-api-key"))
}

// plausibleKey rejects junk before any Redis/Supabase lookup: gw_live_/gw_test_ + 48 hex.
func plausibleKey(k string) bool {
	if len(k) != 56 || !(strings.HasPrefix(k, "gw_live_") || strings.HasPrefix(k, "gw_test_")) {
		return false
	}
	for _, c := range k[8:] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// auth resolves org/project/limits from the API key hash only. Nothing in the request body or
// headers (X-Org-Id etc.) can influence tenant identity.
func auth(store keystore.Store, now func() time.Time, used func(keyID string)) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			secret := extractKey(r)
			if secret == "" {
				writeError(w, r, http.StatusUnauthorized, kindAuth,
					"Missing API key. Send it as 'Authorization: Bearer <key>' or 'x-api-key: <key>'.")
				return
			}
			if !plausibleKey(secret) {
				writeError(w, r, http.StatusUnauthorized, kindAuth, "Invalid API key.")
				return
			}
			asp := trace.From(r.Context()).Start("auth.key_lookup", "")
			info, err := store.Lookup(r.Context(), keystore.HashKey(secret))
			switch {
			case errors.Is(err, keystore.ErrNotFound):
				asp.End("error", "result", "unknown_key")
				writeError(w, r, http.StatusUnauthorized, kindAuth, "Invalid API key.")
				return
			case err != nil:
				asp.End("error", "result", "key_store_unavailable")
				slog.Error("key lookup failed", "request_id", gwctx.RequestID(r.Context()), "err", err)
				w.Header().Set("Retry-After", "5")
				writeError(w, r, http.StatusServiceUnavailable, kindUnavailable, "Authentication service temporarily unavailable.")
				return
			}
			if verr := info.Validate(now()); verr != nil {
				asp.End("error", "result", "revoked_or_expired")
				msg := "API key has been revoked."
				if errors.Is(verr, keystore.ErrExpired) {
					msg = "API key has expired."
				}
				writeError(w, r, http.StatusUnauthorized, kindAuth, msg)
				return
			}
			asp.End("ok", "result", "valid", "key.prefix", info.Prefix)
			if used != nil {
				used(info.ID) // "last used" for the dashboard: throttled and asynchronous, never on the request's critical path
			}
			next.ServeHTTP(w, r.WithContext(gwctx.WithKey(r.Context(), info)))
		})
	}
}
