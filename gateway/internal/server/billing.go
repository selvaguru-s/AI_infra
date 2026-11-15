package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/billing"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
)

// SettingsCache caches the platform price settings for a short time (they change rarely; the request path reads them per request).
func SettingsCache(store billing.Store, ttl time.Duration) func(context.Context) billing.Settings {
	var mu sync.Mutex
	var cur billing.Settings
	var at time.Time
	cur = billing.Settings{DefaultMarkupPct: 5}
	return func(ctx context.Context) billing.Settings {
		mu.Lock()
		defer mu.Unlock()
		if time.Since(at) < ttl {
			return cur
		}
		c, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if s, err := store.Settings(c); err == nil {
			cur = s
		}
		at = time.Now() // on failure keep the last known settings and retry after ttl
		return cur
	}
}

type checkoutRequest struct {
	OrgID     string  `json:"org_id"`
	AmountUSD float64 `json:"amount_usd"`
	Provider  string  `json:"provider"`
}

// POST /admin/v1/billing/checkout: a signed-in owner/admin starts a top-up. Authorization is checked as THE USER (their JWT),
// never with the service key.
func (d Deps) billingCheckout(w http.ResponseWriter, r *http.Request) {
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	var in checkoutRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || !uuidRE.MatchString(strings.ToLower(in.OrgID)) {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "Body must be {org_id, amount_usd, provider}.")
		return
	}
	if in.Provider == "" {
		in.Provider = "dummy"
	}
	org := strings.ToLower(in.OrgID)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	status, raw, err := d.Admin.rpc(ctx, "can_manage_billing", jwt, map[string]string{"p_org": org})
	switch {
	case err != nil || (status != http.StatusOK && status != http.StatusUnauthorized && status != http.StatusForbidden):
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "auth_backend_unavailable", "Could not check your permissions right now.")
		return
	case status != http.StatusOK:
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Your session is invalid or has expired.")
		return
	}
	var allowed bool
	if json.Unmarshal(bytes.TrimSpace(raw), &allowed) != nil || !allowed {
		writeErrorCode(w, r, http.StatusForbidden, kindAuth, "forbidden", "Only an owner or admin of this organization can add credit.")
		return
	}
	if !d.Admin.allow("billing:" + org) {
		w.Header().Set("Retry-After", "60")
		writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "rate_limited", "Too many checkout attempts; try again in a minute.")
		return
	}
	userID := jwtSubject(jwt)
	c, err := d.Billing.CreateCheckout(ctx, org, userID, in.Provider, in.AmountUSD)
	switch {
	case errors.Is(err, billing.ErrAmount):
		msg := strings.TrimPrefix(err.Error(), billing.ErrAmount.Error()+": ")
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_amount", strings.ToUpper(msg[:1])+msg[1:])
		return
	case errors.Is(err, billing.ErrUnknownProvider):
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "unsupported_provider", "That payment method is not available.")
		return
	case err != nil:
		d.Log.Error("checkout failed", "request_id", gwctx.RequestID(r.Context()), "err", err)
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "checkout_failed", "Could not start the checkout. Please try again.")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(c)
}

// POST /billing/webhooks/{provider}: a payment processor tells us a payment finished. Authenticated by the provider's signature
// only (no cookies, no API key); credits are applied idempotently. 2xx = handled (or already handled), 4xx = rejected for good,
// 5xx = please retry.
func (d Deps) billingWebhook(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	if err != nil {
		writeErrorCode(w, r, http.StatusRequestEntityTooLarge, kindBadRequest, "invalid_request", "Webhook body too large.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	out, err := d.Billing.HandleWebhook(ctx, r.PathValue("provider"), r.Header, body)
	switch {
	case err == nil:
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":"` + string(out) + `"}`))
	case errors.Is(err, billing.ErrBadSignature):
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_signature", "Invalid webhook signature.")
	case errors.Is(err, billing.ErrUnknownProvider):
		writeErrorCode(w, r, http.StatusNotFound, kindBadRequest, "unknown_provider", "Unknown payment provider.")
	case errors.Is(err, billing.ErrPayment):
		d.Log.Warn("payment webhook rejected", "err", err)
		writeErrorCode(w, r, http.StatusUnprocessableEntity, kindBadRequest, "payment_mismatch", "The webhook does not match a pending payment.")
	default:
		d.Log.Error("payment webhook failed (the processor should retry)", "err", err)
		writeErrorCode(w, r, http.StatusInternalServerError, kindUpstream, "webhook_failed", "Temporary failure; retry.")
	}
}

// jwtSubject reads the `sub` claim of a JWT that Supabase has ALREADY accepted (can_manage_billing succeeded with it); it is only
// used to attribute the payment, never to authorize anything.
func jwtSubject(jwt string) string {
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		return ""
	}
	b, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var c struct {
		Sub string `json:"sub"`
	}
	if json.Unmarshal(b, &c) != nil || !uuidRE.MatchString(strings.ToLower(c.Sub)) {
		return ""
	}
	return strings.ToLower(c.Sub)
}

// ---------------------------------------------------------------- playground (dashboard)

type playgroundRequest struct {
	OrgID     string `json:"org_id"`
	ProjectID string `json:"project_id"`
}

// playgroundSecret is the project's Playground API key: HMAC-SHA256(service key, project id). It is derived, never stored (only
// its hash is, in api_keys), so it needs no extra configuration and nothing to leak from the database.
func playgroundSecret(serviceKey, projectID string) string {
	m := hmac.New(sha256.New, []byte("playground-key-v1:"+serviceKey))
	m.Write([]byte(projectID))
	return "gw_test_" + hex.EncodeToString(m.Sum(nil))[:48]
}

// POST /admin/v1/playground-key: a signed-in owner/admin/developer asks for the Playground key of one project. Called by the
// dashboard SERVER (never the browser) which then sends the request through the normal /v1 path with it.
func (d Deps) playgroundKey(w http.ResponseWriter, r *http.Request) {
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	var in playgroundRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || !uuidRE.MatchString(strings.ToLower(in.OrgID)) || !uuidRE.MatchString(strings.ToLower(in.ProjectID)) {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "Body must be {org_id, project_id}.")
		return
	}
	org, proj := strings.ToLower(in.OrgID), strings.ToLower(in.ProjectID)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	status, raw, err := d.Admin.rpc(ctx, "can_use_playground", jwt, map[string]string{"p_org": org, "p_project": proj})
	switch {
	case err != nil || (status != http.StatusOK && status != http.StatusUnauthorized && status != http.StatusForbidden):
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "auth_backend_unavailable", "Could not check your permissions right now.")
		return
	case status != http.StatusOK:
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Your session is invalid or has expired.")
		return
	}
	var allowed bool
	if json.Unmarshal(bytes.TrimSpace(raw), &allowed) != nil || !allowed {
		writeErrorCode(w, r, http.StatusForbidden, kindAuth, "forbidden", "Only owners, admins and developers can use the playground.")
		return
	}
	secret := playgroundSecret(d.Admin.ServiceKey, proj)
	sum := sha256.Sum256([]byte(secret))
	st, body, err := d.Admin.rpc(ctx, "playground_ensure_key", "", map[string]string{"p_org": org, "p_project": proj, "p_hash": hex.EncodeToString(sum[:]), "p_prefix": secret[:12]})
	if err != nil || st/100 != 2 {
		d.Log.Error("playground key could not be prepared", "status", st, "err", err, "body", string(body))
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "playground_unavailable", "The playground is not available right now.")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]string{"secret": secret})
}
