package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// VaultBYOK looks up a tenant's own provider key through the get_provider_credentials function
// (service role only), which decrypts it from Supabase Vault.
//
// Decrypted keys live ONLY in this process's memory (never in Redis or logs) for a short TTL:
//   - fresh entries are served without a round trip; "no key" is cached briefly too;
//   - if the key store is down, an already-known key keeps working for StaleMax (so a Supabase
//     outage does not break tenants), while an unknown state is reported as BYOKUnavailable;
//   - a revoked key stops working within TTL.
type VaultBYOK struct {
	baseURL, serviceKey string
	hc                  *http.Client
	ttl, staleMax       time.Duration
	maxEntries          int
	endpointFor         func(provider string) string // provider endpoint override (e.g. mock servers); "" = provider default
	now                 func() time.Time

	mu        sync.Mutex
	cache     map[string]*byokEntry
	failUntil time.Time // after a failed fetch, serve stale entries without retrying until then
	sf        singleflight.Group
}

type byokEntry struct {
	cred    Credential
	id      string
	status  BYOKStatus // BYOKFound or BYOKNone
	fetched time.Time
}

func NewVaultBYOK(baseURL, serviceKey string, ttl time.Duration, endpointFor func(string) string) *VaultBYOK {
	if endpointFor == nil {
		endpointFor = func(string) string { return "" }
	}
	return &VaultBYOK{baseURL: strings.TrimRight(baseURL, "/"), serviceKey: serviceKey, hc: &http.Client{Timeout: 3 * time.Second},
		ttl: ttl, staleMax: time.Hour, maxEntries: 10000, endpointFor: endpointFor, now: time.Now, cache: map[string]*byokEntry{}}
}

func (v *VaultBYOK) Lookup(ctx context.Context, orgID, provider string) (Credential, string, BYOKStatus) {
	k := orgID + "|" + provider
	v.mu.Lock()
	e := v.cache[k]
	skipFetch := !v.failUntil.IsZero() && v.now().Before(v.failUntil)
	v.mu.Unlock()
	now := v.now()
	if e != nil && now.Sub(e.fetched) < v.ttl {
		return e.cred, e.id, e.status
	}
	if e != nil && skipFetch && e.status == BYOKFound && now.Sub(e.fetched) < v.staleMax {
		return e.cred, e.id, e.status
	}
	if skipFetch { // recently failed and nothing usable cached
		return Credential{}, "", BYOKUnavailable
	}
	res, err, _ := v.sf.Do(k, func() (any, error) { return v.fetch(orgID, provider) })
	if err != nil {
		v.mu.Lock()
		v.failUntil = v.now().Add(5 * time.Second)
		v.mu.Unlock()
		slog.Warn("byok key store unavailable", "provider", provider, "err", err) // never logs secrets
		if e != nil && e.status == BYOKFound && now.Sub(e.fetched) < v.staleMax {
			return e.cred, e.id, e.status
		}
		return Credential{}, "", BYOKUnavailable
	}
	ne := res.(*byokEntry)
	return ne.cred, ne.id, ne.status
}

func (v *VaultBYOK) fetch(orgID, provider string) (*byokEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	body, _ := json.Marshal(map[string]string{"p_org": orgID, "p_provider": provider})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, v.baseURL+"/rest/v1/rpc/get_provider_credentials", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("apikey", v.serviceKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := v.hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("key store returned %d", resp.StatusCode) // the body may contain parameters: not included
	}
	var rows []struct {
		ID      string  `json:"id"`
		Secret  string  `json:"secret"`
		BaseURL *string `json:"base_url"`
	}
	if err := json.Unmarshal(raw, &rows); err != nil {
		return nil, fmt.Errorf("decode key store response")
	}
	e := &byokEntry{status: BYOKNone, fetched: v.now()}
	if len(rows) > 0 && rows[0].Secret != "" {
		c := Credential{APIKey: rows[0].Secret, BaseURL: v.endpointFor(provider)}
		if provider == AzureProviderID {
			// a tenant's Azure key goes ONLY to the endpoint the tenant stored, never to our own resource URL (the
			// platform's AZURE_*_BASE_URL): with no stored endpoint the call fails here instead of leaking the key to us
			c.BaseURL = ""
		}
		if rows[0].BaseURL != nil && *rows[0].BaseURL != "" { // a tenant's own Azure endpoint
			c.BaseURL = strings.TrimRight(*rows[0].BaseURL, "/")
		}
		e.cred, e.id, e.status = c, rows[0].ID, BYOKFound
	}
	v.mu.Lock()
	if len(v.cache) >= v.maxEntries { // bounded memory: drop expired entries, then arbitrary ones
		for k, old := range v.cache {
			if v.now().Sub(old.fetched) >= v.ttl || len(v.cache) >= v.maxEntries {
				delete(v.cache, k)
			}
		}
	}
	v.cache[orgID+"|"+provider] = e
	v.failUntil = time.Time{}
	v.mu.Unlock()
	return e, nil
}
