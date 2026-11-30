// Package keystore resolves an API key hash to the org/project/limits it belongs to.
package keystore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"
)

var (
	ErrNotFound    = errors.New("api key not found")
	ErrRevoked     = errors.New("api key revoked")
	ErrExpired     = errors.New("api key expired")
	ErrUnavailable = errors.New("key store unavailable")
)

// KeyInfo is the cached view of one api_keys row (never contains the secret).
type KeyInfo struct {
	ID               string         `json:"id"`
	OrgID            string         `json:"org_id"`
	ProjectID        string         `json:"project_id"`
	Name             string         `json:"name"`
	Environment      string         `json:"environment"`
	Prefix           string         `json:"prefix"`
	MonthlyBudgetUSD *float64       `json:"monthly_budget_usd"`
	DailyBudgetUSD   *float64       `json:"daily_budget_usd"`
	RPM              *int           `json:"rpm"`
	TPM              *int           `json:"tpm"`
	AllowedModels    []string       `json:"allowed_models"`
	IPAllowlist      []string       `json:"ip_allowlist"`
	DefaultTags      map[string]any `json:"default_tags"`
	// set only on platform system keys (playground | eval | monitor, module 3.1a); members cannot write it
	SystemPurpose string `json:"system_purpose"`
	// EFFECTIVE credential settings (key -> project -> org), resolved when the key is loaded:
	// platform | byok | hybrid, and whether a failing BYOK key may fall back to our platform key.
	CredentialMode string `json:"credential_mode"`
	ByokFallback   bool   `json:"byok_fallback_to_platform"`
	// the project's cache controls (projects.cache_settings), loaded with the key
	Cache CacheSettings `json:"cache"`
	// Phase 5 (F1): the project switched training-data collection on (project_training_settings.collect). Read from the
	// cached key, never from the database per request; the request path only reads this bool. It MUST be serialized: the key
	// cache keeps KeyInfo as JSON in Redis, and a field tagged "-" would be lost on every cache hit (found by collect_e2e).
	CollectTraining bool `json:"collect_training"`
	// the org's per-customer-tag monthly budgets (module 2.2), loaded with the key
	TagBudgets []TagBudget `json:"tag_budgets"`
	// org privacy switch (module 2.3): log prompt/response bodies too
	StoreBodies bool `json:"store_bodies"`
	// the org's billing state (module 2.8): credit enforcement and per-org price overrides (nil = platform default)
	Billing BillingState `json:"billing"`
	// Phase 4 (G2): the project's EFFECTIVE security policy (org baseline merged with the project's own, never weaker than the baseline).
	// nil = no guardrail is on. Serialized like everything here (the key cache keeps KeyInfo as JSON in Redis).
	Security *SecurityPolicy `json:"security,omitempty"`
	// model selection (module 3.3a): agents, rules and default models that can apply to this key
	Selection Selection  `json:"selection"`
	ExpiresAt *time.Time `json:"expires_at"`
	RevokedAt *time.Time `json:"revoked_at"`
}

// Validate is evaluated on EVERY request (expiry must never depend on cache age).
func (k *KeyInfo) Validate(now time.Time) error {
	if k.RevokedAt != nil {
		return ErrRevoked
	}
	if k.ExpiresAt != nil && !now.Before(*k.ExpiresAt) {
		return ErrExpired
	}
	return nil
}

// Source is the system of record (Supabase). Store is what the HTTP layer uses.
type Source interface {
	Fetch(ctx context.Context, hash string) (*KeyInfo, error)
}

type Store interface {
	Lookup(ctx context.Context, hash string) (*KeyInfo, error)
}

// HashKey returns the hex SHA-256 of an API key secret, matching api_keys.secret_hash.
func HashKey(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// CacheSettings are a project's exact-cache controls. The exact cache is OFF unless a project opts in.
type CacheSettings struct {
	ExactEnabled       bool `json:"exact_enabled"`
	TTLSeconds         int  `json:"ttl_seconds"`               // 0 = default (1 hour)
	NonzeroTemperature bool `json:"cache_nonzero_temperature"` // also cache requests whose temperature is not 0 / not set
	// semantic cache (module 3.4b): answer a rephrased question from a similar earlier one
	SemanticEnabled    bool    `json:"semantic_enabled"`
	SemanticThreshold  float64 `json:"semantic_threshold"`   // 0 = default (0.95)
	SemanticTTLSeconds int     `json:"semantic_ttl_seconds"` // 0 = default (the exact cache TTL, else 1 hour)
}

// ParseCacheSettings reads projects.cache_settings:
// {"exact":{"enabled":true,"ttl_seconds":3600,"cache_nonzero_temperature":false},"semantic":{"enabled":true,"threshold":0.95,"ttl_seconds":3600}}.
func ParseCacheSettings(raw []byte) CacheSettings {
	var p struct {
		Exact struct {
			Enabled            bool `json:"enabled"`
			TTLSeconds         int  `json:"ttl_seconds"`
			NonzeroTemperature bool `json:"cache_nonzero_temperature"`
		} `json:"exact"`
		Semantic struct {
			Enabled    bool    `json:"enabled"`
			Threshold  float64 `json:"threshold"`
			TTLSeconds int     `json:"ttl_seconds"`
		} `json:"semantic"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &p) != nil {
		return CacheSettings{}
	}
	cs := CacheSettings{ExactEnabled: p.Exact.Enabled, TTLSeconds: p.Exact.TTLSeconds, NonzeroTemperature: p.Exact.NonzeroTemperature,
		SemanticEnabled: p.Semantic.Enabled, SemanticTTLSeconds: p.Semantic.TTLSeconds}
	if t := p.Semantic.Threshold; t >= 0.5 && t <= 1 { // out-of-range values fall back to the default
		cs.SemanticThreshold = t
	}
	return cs
}

// TagBudget caps one org's monthly spend for requests carrying the tag key=value (e.g. customer=acme).
type TagBudget struct {
	Key              string  `json:"tag_key"`
	Value            string  `json:"tag_value"`
	MonthlyBudgetUSD float64 `json:"monthly_budget_usd"`
}

// BillingState is the part of org_billing the request path needs.
type BillingState struct {
	Enforced   bool     `json:"enforced"`   // true: requests served with OUR provider keys need prepaid credit
	MarkupPct  *float64 `json:"markup_pct"` // null = platform default
	ByokFeePct *float64 `json:"byok_fee_pct"`
}
