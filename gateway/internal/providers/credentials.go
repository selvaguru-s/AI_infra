package providers

import (
	"context"
)

// Source says whose account a call is made with.
type Source string

const (
	SourcePlatform Source = "platform" // our provider account: we pay the provider and bill the tenant
	SourceBYOK     Source = "byok"     // the tenant's own provider key: the tenant pays the provider directly
)

// Tenant is the part of an authenticated key that decides which credentials may be used.
type Tenant struct {
	OrgID, ProjectID string
	Mode             string // platform | byok | hybrid ("" = platform)
	ByokFallback     bool   // hybrid/byok: may a failing BYOK key fall back to our platform key?
}

// CredChoice is one usable credential for a provider.
type CredChoice struct {
	Cred   Credential
	Source Source
	ID     string // BYOK credential id (isolates circuit breakers per tenant key); "" for platform
}

// CredentialResolver decides which credentials a request may use, in the order to try them.
type CredentialResolver interface {
	Resolve(ctx context.Context, t Tenant, provider string) []CredChoice
}

// BYOKStatus is the outcome of looking up a tenant's own key.
type BYOKStatus int

const (
	BYOKFound       BYOKStatus = iota
	BYOKNone                   // the tenant has no key for this provider
	BYOKUnavailable            // we could not find out (key store down): treated as "has a key" so we never silently use ours
)

type BYOKSource interface {
	Lookup(ctx context.Context, orgID, provider string) (Credential, string, BYOKStatus)
}

// Resolver implements the three access modes:
//   - platform: only our keys; tenant keys are ignored.
//   - byok:     only the tenant's key for that provider; no key => the provider is unavailable to them.
//   - hybrid:   the tenant's key where they have one, ours for providers where they have none; if
//     ByokFallback is on, our key is also tried after a failing tenant key.
type Resolver struct {
	Platform Credentials // platform keys (environment)
	BYOK     BYOKSource  // may be nil: BYOK modes then find nothing
	Azure    *AzureSet   // may be nil: which provider ids share a tenant's single Azure key
}

func (r *Resolver) platform(ctx context.Context, t Tenant, provider string) []CredChoice {
	if r.Platform == nil {
		return nil
	}
	if c, ok := r.Platform.Get(ctx, t.OrgID, t.ProjectID, provider); ok {
		return []CredChoice{{Cred: c, Source: SourcePlatform}}
	}
	return nil
}

func (r *Resolver) Resolve(ctx context.Context, t Tenant, provider string) []CredChoice {
	switch t.Mode {
	case "", "platform":
		return r.platform(ctx, t, provider)
	case "byok", "hybrid":
		st := BYOKNone
		var cred Credential
		var id string
		if r.BYOK != nil {
			// a tenant's one Azure key serves every Azure resource; platform keys below stay per provider id
			cred, id, st = r.BYOK.Lookup(ctx, t.OrgID, r.Azure.BYOKProvider(provider))
		}
		switch st {
		case BYOKFound:
			out := []CredChoice{{Cred: cred, Source: SourceBYOK, ID: id}}
			if t.ByokFallback {
				out = append(out, r.platform(ctx, t, provider)...)
			}
			return out
		case BYOKUnavailable:
			if t.ByokFallback {
				return r.platform(ctx, t, provider)
			}
			return nil
		default: // BYOKNone
			if t.Mode == "hybrid" {
				return r.platform(ctx, t, provider)
			}
			return nil
		}
	}
	return nil // unknown mode: refuse rather than guess who pays
}

// KeyValidator is implemented by adapters that can check an API key with the provider cheaply
// (a free "list models" style call) without generating anything. Used when a tenant saves a key.
type KeyValidator interface {
	// ValidateKey returns nil for a working key, an error of KindAuth for a rejected key, and other
	// kinds when the provider could not be reached or answered unexpectedly.
	ValidateKey(ctx context.Context, cred Credential) error
}

// ProviderModel is one model a provider says it offers. ContextLength and MaxOutput are 0 when the provider does not say.
type ProviderModel struct {
	ID            string
	ContextLength int
	MaxOutput     int
}

// ModelList is the answer of a list-models call. Notes carry non-fatal findings in plain words (for example "the key may not list
// inference profiles"); they never contain the key or the provider's raw error text.
type ModelList struct {
	Models []ProviderModel
	Notes  []string
}

// ModelLister is implemented by adapters that can list the models a credential may use (read-only, no tokens spent).
// Used by the platform-admin catalog check; prices are NOT part of any provider's list.
type ModelLister interface {
	ListModels(ctx context.Context, cred Credential) (ModelList, error)
}

// MaxListPages bounds the paging of every list-models call (a runaway or hostile server cannot loop us forever).
const MaxListPages = 20
