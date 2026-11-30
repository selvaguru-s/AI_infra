package keystore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

// selectColsNoPolicy is the key lookup without the security policy: used only when the database does not have the policy column yet.
const selectColsNoPolicy = "id,org_id,project_id,name,environment,prefix,monthly_budget_usd,daily_budget_usd,rpm,tpm,allowed_models,ip_allowlist,default_tags,system_purpose,expires_at,revoked_at," +
	"credential_mode,byok_fallback_to_platform,profile_id,projects(credential_mode,byok_fallback_to_platform,cache_settings,routing_settings,project_training_settings(collect))," +
	"orgs(credential_mode,byok_fallback_to_platform,store_bodies,default_model,org_billing(enforced,markup_pct,byok_fee_pct),tag_budgets(tag_key,tag_value,monthly_budget_usd)," +
	"model_profiles(id,project_id,name,mode,fixed_model,goal,limits,fallbacks,locked,cascade),model_rules(id,scope,scope_id,pattern,action,target,goal,priority,enabled,split_pct))"

// policyCol is the project's effective security policy (Phase 4 G2): a computed column of projects, merged in the database
// (public.effective_security_policy), so the lookup stays one query and the gateway merges nothing.
const policyCol = "effective_security_policy"

var selectCols = strings.Replace(selectColsNoPolicy, "project_training_settings(collect)", "project_training_settings(collect),"+policyCol, 1)

type modeFields struct {
	Mode     *string `json:"credential_mode"`
	Fallback *bool   `json:"byok_fallback_to_platform"`
}

// overrides carries the raw (nullable) settings of the key, its project and its org.
type projectFields struct {
	modeFields
	CacheSettings   json.RawMessage `json:"cache_settings"`
	RoutingSettings json.RawMessage `json:"routing_settings"`
	// one-to-one embed (the table's primary key is the project): an object, or null when the project never touched the switch
	Training *struct {
		Collect bool `json:"collect"`
	} `json:"project_training_settings"`
	Security json.RawMessage `json:"effective_security_policy"` // null when nothing is on (or the database has no such column yet)
}

type orgFields struct {
	modeFields
	TagBudgets  []TagBudget   `json:"tag_budgets"`
	StoreBodies bool          `json:"store_bodies"`
	OrgBilling  *BillingState `json:"org_billing"`
	// model selection (module 3.3a)
	DefaultModel *string   `json:"default_model"`
	Profiles     []Profile `json:"model_profiles"`
	Rules        []Rule    `json:"model_rules"`
}

type overrides struct {
	modeFields
	ProfileID *string       `json:"profile_id"`
	Project   projectFields `json:"projects"`
	Org       orgFields     `json:"orgs"`
}

// effective applies "most specific wins": key, then project, then org, then the platform default.
func (o overrides) effective() (mode string, fallback bool) {
	mode = "platform"
	for _, m := range []modeFields{o.Org.modeFields, o.Project.modeFields, o.modeFields} { // least to most specific
		if m.Mode != nil && *m.Mode != "" {
			mode = *m.Mode
		}
		if m.Fallback != nil {
			fallback = *m.Fallback
		}
	}
	return mode, fallback
}

var hexHash = regexp.MustCompile(`^[0-9a-f]{64}$`)

// SupabaseSource reads api_keys through PostgREST with the server-side secret key.
type SupabaseSource struct {
	baseURL        string
	secret         string
	hc             *http.Client
	warnedNoPolicy atomic.Bool
}

func NewSupabaseSource(baseURL, secretKey string) *SupabaseSource {
	return &SupabaseSource{
		baseURL: strings.TrimRight(baseURL, "/"),
		secret:  secretKey,
		hc:      &http.Client{Timeout: 3 * time.Second},
	}
}

func (s *SupabaseSource) Fetch(ctx context.Context, hash string) (*KeyInfo, error) {
	if !hexHash.MatchString(hash) {
		return nil, ErrNotFound
	}
	q := url.Values{}
	q.Set("secret_hash", "eq."+hash)
	return s.fetchKey(ctx, q)
}

// KeyByID loads a key of org by id, with everything Fetch loads (the "Why this model?" tester, module 3.3d).
func (s *SupabaseSource) KeyByID(ctx context.Context, orgID, keyID string) (*KeyInfo, error) {
	if !uuidRE.MatchString(orgID) || !uuidRE.MatchString(keyID) {
		return nil, ErrNotFound
	}
	q := url.Values{}
	q.Set("id", "eq."+keyID)
	q.Set("org_id", "eq."+orgID)
	return s.fetchKey(ctx, q)
}

func (s *SupabaseSource) fetchKey(ctx context.Context, q url.Values) (*KeyInfo, error) {
	q.Set("select", selectCols)
	q.Set("limit", "1")
	info, err := s.fetchKeyQ(ctx, q)
	var ne *noPolicyColumnError
	if errors.As(err, &ne) { // the gateway was deployed before the G2 migration: serve keys without a policy rather than refuse every request
		if s.warnedNoPolicy.CompareAndSwap(false, true) {
			slog.Warn("the database has no effective_security_policy column yet (apply migration 20261130000001); security policies are NOT enforced until then")
		}
		q.Set("select", selectColsNoPolicy)
		return s.fetchKeyQ(ctx, q)
	}
	return info, err
}

// noPolicyColumnError: PostgREST answered 400 because it does not know the policy column (the migration is not applied).
type noPolicyColumnError struct{ msg string }

func (e *noPolicyColumnError) Error() string { return e.msg }

func (s *SupabaseSource) fetchKeyQ(ctx context.Context, q url.Values) (*KeyInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.baseURL+"/rest/v1/api_keys?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("apikey", s.secret) // new-style secret keys are sent as apikey only
	req.Header.Set("Accept", "application/json")
	resp, err := s.hc.Do(req)
	if err != nil && ctx.Err() == nil { // the REQUEST is still alive, so this was the HTTP client's own timeout or a transport error
		// one quick retry for a transient transport error or client timeout (e.g. "connection reset by peer", a slow hosted database):
		// a cold key lookup that fails would otherwise surface as a 503 to the caller
		time.Sleep(100 * time.Millisecond)
		resp, err = s.hc.Do(req.Clone(ctx))
	}
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusBadRequest && bytes.Contains(body, []byte(policyCol)) {
			return nil, &noPolicyColumnError{msg: fmt.Sprintf("supabase returned %d: %.200s", resp.StatusCode, body)}
		}
		return nil, fmt.Errorf("supabase returned %d: %.200s", resp.StatusCode, body)
	}
	var rows []KeyInfo
	var ov []overrides
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, fmt.Errorf("decode supabase response: %w", err)
	}
	if err := json.Unmarshal(body, &ov); err != nil || len(ov) != len(rows) {
		return nil, fmt.Errorf("decode supabase response (credential settings): %v", err)
	}
	if len(rows) == 0 {
		return nil, ErrNotFound
	}
	rows[0].CredentialMode, rows[0].ByokFallback = ov[0].effective()
	rows[0].Cache = ParseCacheSettings(ov[0].Project.CacheSettings)
	rows[0].TagBudgets = ov[0].Org.TagBudgets
	rows[0].StoreBodies = ov[0].Org.StoreBodies
	rows[0].CollectTraining = ov[0].Project.Training != nil && ov[0].Project.Training.Collect
	rows[0].Security = ParseSecurityPolicy(ov[0].Project.Security)
	if b := ov[0].Org.OrgBilling; b != nil {
		rows[0].Billing = *b
	}
	rows[0].Selection = buildSelection(rows[0].ID, rows[0].ProjectID, ov[0].ProfileID, ov[0].Org.DefaultModel, ov[0].Project.RoutingSettings, ov[0].Org.Profiles, ov[0].Org.Rules)
	return &rows[0], nil
}

var uuidRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// ProjectSelection is the model selection a request of this project sees when no particular key is involved: org and
// project defaults, the org's agents usable by the project, and its org/project/agent rules (no key rules, no key agent).
func (s *SupabaseSource) ProjectSelection(ctx context.Context, orgID, projectID string) (Selection, error) {
	if !uuidRE.MatchString(orgID) || !uuidRE.MatchString(projectID) {
		return Selection{}, ErrNotFound
	}
	q := url.Values{}
	q.Set("id", "eq."+projectID)
	q.Set("org_id", "eq."+orgID)
	q.Set("select", "routing_settings,orgs(default_model,model_profiles(id,project_id,name,mode,fixed_model,goal,limits,fallbacks,locked,cascade),model_rules(id,scope,scope_id,pattern,action,target,goal,priority,enabled,split_pct))")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.baseURL+"/rest/v1/projects?"+q.Encode(), nil)
	if err != nil {
		return Selection{}, err
	}
	req.Header.Set("apikey", s.secret)
	req.Header.Set("Accept", "application/json")
	resp, err := s.hc.Do(req)
	if err != nil {
		return Selection{}, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return Selection{}, fmt.Errorf("supabase returned %d: %.200s", resp.StatusCode, body)
	}
	var rows []struct {
		Routing json.RawMessage `json:"routing_settings"`
		Org     orgFields       `json:"orgs"`
	}
	if err := json.Unmarshal(body, &rows); err != nil {
		return Selection{}, err
	}
	if len(rows) == 0 {
		return Selection{}, ErrNotFound
	}
	return buildSelection("", projectID, nil, rows[0].Org.DefaultModel, rows[0].Routing, rows[0].Org.Profiles, rows[0].Org.Rules), nil
}
