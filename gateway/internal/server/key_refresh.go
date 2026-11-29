package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// KeyExpirer is implemented by keystore.Cache: it marks one cached key as out of date.
type KeyExpirer interface {
	Expire(ctx context.Context, hash string) error
}

type keyRefreshBody struct {
	KeyID string `json:"key_id"`
}

var hexHashRE = func(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// keyRefresh (Phase 4 P2) lets the dashboard apply a key change at once: after a person edits, rotates or revokes a key,
// the dashboard calls this with THEIR session token and the key id. The gateway checks, as that person (row-level
// security on api_keys: owner, admin or developer of the key's organization), that they may see the key; only then it
// reads the key's hash with the service key and marks the cached entry out of date, so the next request re-reads the key.
// It never returns key data. Without a cache that supports it, it answers refreshed=false (changes then apply within the TTL).
func (d Deps) keyRefresh(w http.ResponseWriter, r *http.Request) {
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	var in keyRefreshBody
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || !uuidRE.MatchString(strings.ToLower(in.KeyID)) {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "Body must be {key_id}.")
		return
	}
	id := strings.ToLower(in.KeyID)
	if !d.Admin.allowN("key-refresh:"+id, 30) {
		writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "rate_limit_exceeded", "Too many refreshes for this key. Try again in a minute.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	// 1. as the signed-in person: row-level security decides whether they may see this key
	status, raw, err := d.Admin.rest(ctx, "api_keys?select=id&id=eq."+url.QueryEscape(id), jwt)
	switch {
	case err != nil || (status != http.StatusOK && status != http.StatusUnauthorized && status != http.StatusForbidden):
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "auth_backend_unavailable", "Could not check your permissions right now.")
		return
	case status != http.StatusOK:
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Your session is invalid or has expired.")
		return
	}
	var seen []struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(raw, &seen) != nil || len(seen) != 1 {
		writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "key_not_found", "No such key, or you may not manage it.")
		return
	}

	exp, ok := d.Keys.(KeyExpirer)
	if !ok {
		writeFeedbackJSON(w, http.StatusOK, map[string]any{"object": "key.refresh", "refreshed": false})
		return
	}
	// 2. with the service key: the hash the cache is keyed by (never sent to the browser)
	status, raw, err = d.Admin.rest(ctx, "api_keys?select=secret_hash&id=eq."+url.QueryEscape(id), "")
	var rows []struct {
		Hash string `json:"secret_hash"`
	}
	if err != nil || status != http.StatusOK || json.Unmarshal(raw, &rows) != nil || len(rows) != 1 || !hexHashRE(rows[0].Hash) {
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "key_backend_unavailable", "Could not refresh the key right now. The change applies within a minute.")
		return
	}
	if err := exp.Expire(ctx, rows[0].Hash); err != nil {
		d.Log.Warn("key refresh failed", "key_id", id, "err", err)
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "key_cache_unavailable", "Could not refresh the key right now. The change applies within a minute.")
		return
	}
	writeFeedbackJSON(w, http.StatusOK, map[string]any{"object": "key.refresh", "refreshed": true})
}

// rest is a PostgREST GET. bearer == "" uses the service key; otherwise the caller's JWT with the publishable key.
func (a *AdminConfig) rest(ctx context.Context, path, bearer string) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(a.SupabaseURL, "/")+"/rest/v1/"+path, nil)
	if err != nil {
		return 0, nil, err
	}
	if bearer == "" {
		req.Header.Set("apikey", a.ServiceKey)
	} else {
		req.Header.Set("apikey", a.PublishableKey)
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := a.client().Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, raw, nil
}
