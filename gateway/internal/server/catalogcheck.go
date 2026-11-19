package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalogcheck"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const (
	catalogCheckPerMinute = 3
	catalogCheckTimeout   = 12 * time.Second
)

// POST /admin/v1/catalog-check: a PLATFORM ADMIN asks which of our catalog routes use model ids the provider does not list, and which
// provider models we do not list. Read only. It uses the platform keys (env) of providers that can list models; tenants' keys are never
// touched, prices are never compared, and nothing is written. Never returns keys or the providers' raw error text.
func (d Deps) catalogCheck(w http.ResponseWriter, r *http.Request) {
	a := d.Admin
	rid := gwctx.RequestID(r.Context())
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	// 1. authorization FIRST, as the user: nobody who is not a platform admin makes us call any provider
	status, raw, err := a.rpc(ctx, "is_platform_admin", jwt, map[string]string{})
	switch {
	case err != nil:
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "auth_backend_unavailable", "Could not check your permissions right now.")
		return
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Your session is invalid or has expired.")
		return
	case status != http.StatusOK:
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "auth_backend_unavailable", "Could not check your permissions right now.")
		return
	}
	var admin bool
	if json.Unmarshal(bytes.TrimSpace(raw), &admin) != nil || !admin {
		writeErrorCode(w, r, http.StatusForbidden, kindAuth, "forbidden", "Only a platform admin can check the catalog against the providers.")
		return
	}
	if !a.allowN("catalog-check", catalogCheckPerMinute) {
		w.Header().Set("Retry-After", "60")
		writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "rate_limited", "The catalog was checked a moment ago; try again in a minute.")
		return
	}

	// 2. our enabled routes per provider (public models only), then each provider's own list, in parallel
	ours := map[string][]catalogcheck.Route{}
	if d.Models != nil {
		for _, m := range d.Models.List("") {
			maxOut := 0
			if m.MaxOutputTokens != nil {
				maxOut = *m.MaxOutputTokens
			}
			for _, rt := range m.Routes { // Routes = enabled routes only
				ours[rt.Provider] = append(ours[rt.Provider], catalogcheck.Route{Model: m.PublicName, ProviderModelID: rt.ProviderModelID, Priority: rt.Priority, ContextLength: m.ContextLength, MaxOutput: maxOut})
			}
		}
	}
	names := make([]string, 0, len(a.Listers))
	for n := range a.Listers {
		names = append(names, n)
	}
	sort.Strings(names)
	results := make([]catalogcheck.Result, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = checkProvider(ctx, a, name, ours[name], rid)
		}()
	}
	wg.Wait()
	d.Log.Info("catalog check", "request_id", rid, "providers", len(results))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"checked_at": time.Now().UTC().Format(time.RFC3339), "providers": results})
}

func checkProvider(ctx context.Context, a *AdminConfig, name string, ours []catalogcheck.Route, rid string) catalogcheck.Result {
	empty := func(status, msg string) catalogcheck.Result {
		return catalogcheck.Result{Provider: name, Status: status, Message: msg, Checked: len(ours), Missing: []catalogcheck.Missing{}, FoundAs: []catalogcheck.FoundAs{},
			Extra: []catalogcheck.Extra{}, Differs: []catalogcheck.Differs{}, Notes: []string{}}
	}
	if a.PlatformCred == nil {
		return empty("no_credentials", "The gateway has no platform key for this provider.")
	}
	cred, ok := a.PlatformCred(ctx, name)
	if !ok {
		return empty("no_credentials", "The gateway has no platform key for this provider, so its models cannot be listed.")
	}
	lctx, cancel := context.WithTimeout(ctx, catalogCheckTimeout)
	defer cancel()
	list, err := a.Listers[name].ListModels(lctx, cred)
	if err != nil {
		var pe *providers.Error
		if errors.As(err, &pe) && pe.Kind == providers.KindAuth {
			return empty("auth_failed", "The provider rejected the platform key, or the key is not allowed to list models.")
		}
		slog.Warn("catalog check: listing failed", "request_id", rid, "provider", name, "err", errClass(err)) // the kind, never the provider's text
		return empty("unavailable", "Could not list this provider's models right now. Try again in a moment.")
	}
	return catalogcheck.Compare(name, ours, list)
}
