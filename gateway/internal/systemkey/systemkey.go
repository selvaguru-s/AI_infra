// Package systemkey derives the per-project "system" API keys the platform itself uses to send traffic through the
// normal gateway path: the dashboard Playground, the eval worker (module 3.9) and quality monitors (3.10). Such
// traffic is authenticated, limited, billed and logged exactly like a customer's own requests.
//
// A secret is HMAC-SHA256(purpose label + service key, project id): derived, never stored (only its hash is, in
// api_keys, with system_purpose set). Rotating the service key changes every derived secret; Ensure then moves the
// project's key row to the new hash.
package systemkey

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

const (
	Playground = "playground"
	Eval       = "eval"
	Monitor    = "monitor"
)

// Valid reports whether p is a known purpose (the database enforces the same list).
func Valid(p string) bool { return p == Playground || p == Eval || p == Monitor }

// Secret is the project's key for purpose. The playground label is unchanged from module 2.8b, so existing
// Playground keys keep working.
func Secret(purpose, serviceKey, projectID string) string {
	m := hmac.New(sha256.New, []byte(purpose+"-key-v1:"+serviceKey))
	m.Write([]byte(projectID))
	return "gw_test_" + hex.EncodeToString(m.Sum(nil))[:48]
}

// Hash is what api_keys.secret_hash stores (same as keystore.HashKey).
func Hash(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// RPC calls a Supabase function with the service key and returns the HTTP status and body.
type RPC func(ctx context.Context, fn string, payload any) (int, []byte, error)

// Ensure makes sure the project's key for purpose exists and is active, and returns its secret.
func Ensure(ctx context.Context, rpc RPC, serviceKey, purpose, orgID, projectID string) (string, error) {
	if !Valid(purpose) {
		return "", fmt.Errorf("systemkey: unknown purpose %q", purpose)
	}
	secret := Secret(purpose, serviceKey, projectID)
	st, body, err := rpc(ctx, "system_key_ensure", map[string]string{
		"p_org": orgID, "p_project": projectID, "p_purpose": purpose, "p_hash": Hash(secret), "p_prefix": secret[:12],
	})
	if err != nil {
		return "", fmt.Errorf("systemkey: %w", err)
	}
	if st/100 != 2 {
		return "", fmt.Errorf("systemkey: system_key_ensure returned %d: %.200s", st, body)
	}
	return secret, nil
}

// Source is the request-log "source" of a key: its system purpose, or "app" for a customer's own key.
func Source(systemPurpose string) string {
	if Valid(systemPurpose) {
		return systemPurpose
	}
	return "app"
}
