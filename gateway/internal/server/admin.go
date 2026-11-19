package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	bedrockprov "github.com/selva/ai-gateway/gateway/internal/providers/bedrock"
)

// AdminConfig enables the management API (/admin/v1/...). It is NOT part of the data plane: it is
// authenticated with a signed-in user's Supabase JWT, never with a gateway API key.
type AdminConfig struct {
	SupabaseURL    string
	PublishableKey string                            // forwarded as `apikey` together with the user's JWT
	ServiceKey     string                            // only used to mark a credential validated
	Validators     map[string]providers.KeyValidator // provider name -> key check
	Endpoint       func(provider string) string      // provider endpoint override (mock servers); "" = provider default
	Listers        map[string]providers.ModelLister   // provider name -> model list (the platform-admin catalog check)
	PlatformCred   func(ctx context.Context, provider string) (providers.Credential, bool) // the PLATFORM key of a provider (env); tenants' keys are never used
	HC             *http.Client

	mu      sync.Mutex
	buckets map[string][]time.Time // org -> recent attempts (rate limit)
	now     func() time.Time
}

var (
	uuidRE      = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	azureHostRE = regexp.MustCompile(`^[a-z0-9-]+\.(openai|cognitiveservices)\.azure\.com$`)
)

const adminAttemptsPerMinute = 10

func (a *AdminConfig) client() *http.Client {
	if a.HC == nil {
		a.HC = &http.Client{Timeout: 12 * time.Second}
	}
	return a.HC
}

// allow is a per-org rate limit: key validation calls a provider with a user-supplied secret, so it
// must not be usable as a bulk key-testing service.
func (a *AdminConfig) allow(org string) bool { return a.allowN(org, adminAttemptsPerMinute) }

// allowN is allow with its own limit (the catalog check lists models at every provider, so it gets a much lower one).
func (a *AdminConfig) allowN(bucket string, limit int) bool {
	org := bucket
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.buckets == nil {
		a.buckets = map[string][]time.Time{}
	}
	now := time.Now()
	if a.now != nil {
		now = a.now()
	}
	kept := a.buckets[org][:0]
	for _, t := range a.buckets[org] {
		if now.Sub(t) < time.Minute {
			kept = append(kept, t)
		}
	}
	if len(kept) >= limit {
		a.buckets[org] = kept
		return false
	}
	a.buckets[org] = append(kept, now)
	return true
}

// validBaseURL is the SSRF guard. Only Azure OpenAI takes a tenant-supplied endpoint, and only a
// real Azure host over https: no IPs, no userinfo, no odd ports, no paths, no look-alike hosts.
func validBaseURL(provider, raw string) (string, error) {
	if provider != "azure-openai" {
		if raw != "" {
			return "", errors.New("base_url is only supported for azure-openai")
		}
		return "", nil
	}
	if raw == "" {
		return "", errors.New("azure-openai needs base_url like https://<resource>.openai.azure.com")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") ||
		(u.Port() != "" && u.Port() != "443") || !azureHostRE.MatchString(strings.ToLower(u.Hostname())) {
		return "", errors.New("base_url must be https://<resource>.openai.azure.com (or .cognitiveservices.azure.com)")
	}
	return "https://" + strings.ToLower(u.Hostname()), nil
}

// rpc calls a Supabase function. bearer == "" uses the service key; otherwise the caller's JWT with
// the publishable key (so row-level security and role checks apply to THEM, not to us).
func (a *AdminConfig) rpc(ctx context.Context, fn, bearer string, payload any) (int, []byte, error) {
	b, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(a.SupabaseURL, "/")+"/rest/v1/rpc/"+fn, bytes.NewReader(b))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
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

func bearerOf(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if len(h) < 8 || !strings.EqualFold(h[:7], "bearer ") {
		return ""
	}
	t := strings.TrimSpace(h[7:])
	if len(t) > 4096 || strings.Count(t, ".") != 2 { // looks like a JWT; Supabase does the real verification
		return ""
	}
	return t
}

type credentialRequest struct {
	OrgID    string `json:"org_id"`
	Provider string `json:"provider"`
	Label    string `json:"label"`
	APIKey   string `json:"api_key"`
	BaseURL  string `json:"base_url"`
	Region   string `json:"region"` // Bedrock only (AWS region name); the endpoint is built from it, never taken from the caller
}

// POST /admin/v1/provider-credentials: save a tenant's own provider key (BYOK).
func (d Deps) createCredential(w http.ResponseWriter, r *http.Request) {
	a := d.Admin
	rid := gwctx.RequestID(r.Context())
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	var in credentialRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "Request body must be a JSON object with org_id, provider, api_key (and optionally label, base_url, region).")
		return
	}
	in.Provider = strings.ToLower(strings.TrimSpace(in.Provider))
	validator := a.Validators[in.Provider]
	switch {
	case !uuidRE.MatchString(strings.ToLower(in.OrgID)):
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "org_id must be a UUID.")
		return
	case validator == nil:
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "unsupported_provider", "This provider does not support your own keys.")
		return
	case len(in.APIKey) < 8 || len(in.APIKey) > 512 || strings.ContainsAny(in.APIKey, " \t\r\n"):
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "api_key must be 8-512 characters without whitespace.")
		return
	case len(in.Label) > 120:
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "label is too long (max 120).")
		return
	}
	org := strings.ToLower(in.OrgID)
	in.Region = strings.ToLower(strings.TrimSpace(in.Region))
	switch {
	case in.Provider == "bedrock" && !bedrockprov.ValidRegion(in.Region):
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_region", "region must be an AWS region name like us-east-1.")
		return
	case in.Provider != "bedrock" && in.Region != "":
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_region", "region is only supported for bedrock.")
		return
	}
	// the endpoint is checked up front (pure validation, SSRF guard): rejecting it needs no backend call
	baseURL, err := validBaseURL(in.Provider, strings.TrimSpace(in.BaseURL))
	if err != nil {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_base_url", err.Error())
		return
	}

	// 1. authorization FIRST: nobody may use us to probe a key unless they could save it
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	status, raw, err := a.rpc(ctx, "can_manage_provider_credentials", jwt, map[string]string{"p_org": org})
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
	var allowed bool
	if json.Unmarshal(bytes.TrimSpace(raw), &allowed) != nil || !allowed {
		writeErrorCode(w, r, http.StatusForbidden, kindAuth, "forbidden", "Only an owner or admin of this organization can manage provider keys.")
		return
	}
	if !a.allow(org) {
		w.Header().Set("Retry-After", "60")
		writeErrorCode(w, r, http.StatusTooManyRequests, kindRateLimit, "rate_limited", "Too many key checks for this organization; try again in a minute.")
		return
	}

	// 2. the key itself, checked with the provider (the endpoint was already vetted above)
	cred := providers.Credential{APIKey: in.APIKey, BaseURL: baseURL, Region: in.Region}
	if baseURL == "" && a.Endpoint != nil {
		cred.BaseURL = a.Endpoint(in.Provider)
	}
	vctx, vcancel := context.WithTimeout(ctx, 10*time.Second)
	verr := validator.ValidateKey(vctx, cred)
	vcancel()
	if verr != nil {
		var pe *providers.Error
		if errors.As(verr, &pe) && pe.Kind == providers.KindAuth {
			writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_provider_key", "The provider rejected this API key. Check it and try again.")
			return
		}
		slog.Warn("provider key check inconclusive", "request_id", rid, "provider", in.Provider, "err", errClass(verr))
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "could_not_verify_key", "Could not verify the key with the provider right now. Nothing was saved; please try again.")
		return
	}

	// 4. store it (under the USER's identity: the database re-checks the role and writes to Vault)
	payload := map[string]any{"p_org": org, "p_provider": in.Provider, "p_label": nilIfEmpty(in.Label), "p_secret": in.APIKey, "p_base_url": nilIfEmpty(baseURL), "p_region": nilIfEmpty(in.Region)}
	status, raw, err = a.rpc(ctx, "create_provider_credential", jwt, payload)
	if err != nil || status != http.StatusOK {
		code := dbErrorCode(raw)
		switch {
		case err == nil && code == "42501":
			writeErrorCode(w, r, http.StatusForbidden, kindAuth, "forbidden", "Only an owner or admin of this organization can manage provider keys.")
		case err == nil && code == "22023":
			writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "The key or endpoint was rejected by the database checks.")
		default: // never forward the database's text: it can echo parameters
			slog.Error("storing provider credential failed", "request_id", rid, "status", status, "db_code", code)
			writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "store_failed", "The key was valid but could not be saved. Please try again.")
		}
		return
	}
	var rows []struct {
		ID       string  `json:"id"`
		Provider string  `json:"provider"`
		KeyHint  string  `json:"key_hint"`
		BaseURL  *string `json:"base_url"`
		Region   *string `json:"region"`
	}
	if json.Unmarshal(raw, &rows) != nil || len(rows) != 1 {
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "store_failed", "The key was saved but the response was unreadable.")
		return
	}
	// 5. record that the gateway verified it (service role: tenants cannot set this themselves)
	validated := true
	if s, _, e := a.rpc(ctx, "mark_provider_credential_validated", "", map[string]string{"p_id": rows[0].ID}); e != nil || s >= 300 {
		validated = false
		slog.Warn("could not mark credential validated", "request_id", rid, "credential_id", rows[0].ID)
	}
	d.Log.Info("provider credential saved", "request_id", rid, "org_id", org, "provider", in.Provider, "credential_id", rows[0].ID, "validated", validated)

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]any{"id": rows[0].ID, "provider": rows[0].Provider, "key_hint": rows[0].KeyHint, "base_url": rows[0].BaseURL, "region": rows[0].Region, "validated": validated})
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func dbErrorCode(raw []byte) string {
	var e struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(raw, &e)
	return e.Code
}

// errClass logs the KIND of failure, not its text (provider error text can include request details).
func errClass(err error) string {
	var pe *providers.Error
	if errors.As(err, &pe) {
		return "kind=" + string(rune('0'+int(pe.Kind)))
	}
	return "other"
}
