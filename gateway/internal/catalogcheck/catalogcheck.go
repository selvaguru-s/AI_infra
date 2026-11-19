// Package catalogcheck compares OUR catalog routes for one provider with the list of models that provider says a key may use.
// It is pure (no I/O): the platform-admin check in the admin API feeds it. Prices are never compared: no provider publishes them
// through its API.
package catalogcheck

import (
	"regexp"
	"sort"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// Route is one of OUR enabled routes at the provider, with its model's sizes (0 = unknown).
type Route struct {
	Model           string // our public model name
	ProviderModelID string
	Priority        int
	ContextLength   int
	MaxOutput       int
}

type Missing struct {
	Model           string `json:"model"`
	ProviderModelID string `json:"provider_model_id"`
	Priority        int    `json:"priority"`
}

// FoundAs: the provider has no model with exactly our id, but a dated version of it ("gpt-5" -> "gpt-5-2025-08-07"). Not broken.
type FoundAs struct {
	Model           string `json:"model"`
	ProviderModelID string `json:"provider_model_id"`
	FoundAs         string `json:"found_as"`
}

type Extra struct {
	ID            string `json:"id"`
	ContextLength int    `json:"context_length,omitempty"`
}

type Differs struct {
	Model           string `json:"model"`
	ProviderModelID string `json:"provider_model_id"`
	Field           string `json:"field"` // "context" or "max_output"
	Ours            int    `json:"ours"`
	Theirs          int    `json:"theirs"`
}

// MaxExtra caps the "not in our catalog" list (the total is still reported).
const MaxExtra = 50

type Result struct {
	Provider   string    `json:"provider"`
	Status     string    `json:"status"` // ok | no_credentials | no_lister | auth_failed | unavailable
	Message    string    `json:"message,omitempty"`
	Listed     int       `json:"listed"`
	Checked    int       `json:"checked"` // how many of our routes were compared
	Missing    []Missing `json:"missing"`
	FoundAs    []FoundAs `json:"found_as"`
	Extra      []Extra   `json:"extra"`
	ExtraTotal int       `json:"extra_total"`
	Differs    []Differs `json:"differs"`
	Notes      []string  `json:"notes"`
}

var datedSuffix = regexp.MustCompile(`^(\d{8}|\d{4}-\d{2}-\d{2})$`)

// datedVariant reports whether theirs is ours plus a date suffix ("-20250101" or "-2025-01-01").
func datedVariant(ours, theirs string) bool {
	rest, ok := strings.CutPrefix(theirs, ours+"-")
	return ok && datedSuffix.MatchString(rest)
}

// Compare matches our routes against the provider's list. Matching is exact, or by a dated variant (reported as FoundAs so a dated
// alias is not called broken). Bedrock region prefixes ("us.", "eu.") are part of the id and are compared exactly.
func Compare(provider string, ours []Route, theirs providers.ModelList) Result {
	r := Result{Provider: provider, Status: "ok", Listed: len(theirs.Models), Checked: len(ours),
		Missing: []Missing{}, FoundAs: []FoundAs{}, Extra: []Extra{}, Differs: []Differs{}, Notes: append([]string{}, theirs.Notes...)}
	byID := make(map[string]providers.ProviderModel, len(theirs.Models))
	ids := make([]string, 0, len(theirs.Models))
	for _, m := range theirs.Models {
		if _, dup := byID[m.ID]; !dup {
			ids = append(ids, m.ID)
		}
		byID[m.ID] = m
	}
	sort.Strings(ids)
	matched := map[string]bool{}
	for _, o := range ours {
		pm, ok := byID[o.ProviderModelID]
		found := o.ProviderModelID
		if !ok {
			for _, id := range ids { // sorted, so the first dated variant is the same on every run
				if datedVariant(o.ProviderModelID, id) {
					pm, ok, found = byID[id], true, id
					r.FoundAs = append(r.FoundAs, FoundAs{Model: o.Model, ProviderModelID: o.ProviderModelID, FoundAs: id})
					break
				}
			}
		}
		if !ok {
			r.Missing = append(r.Missing, Missing{Model: o.Model, ProviderModelID: o.ProviderModelID, Priority: o.Priority})
			continue
		}
		matched[found] = true
		if pm.ContextLength > 0 && o.ContextLength > 0 && pm.ContextLength != o.ContextLength {
			r.Differs = append(r.Differs, Differs{o.Model, o.ProviderModelID, "context", o.ContextLength, pm.ContextLength})
		}
		if pm.MaxOutput > 0 && o.MaxOutput > 0 && pm.MaxOutput != o.MaxOutput {
			r.Differs = append(r.Differs, Differs{o.Model, o.ProviderModelID, "max_output", o.MaxOutput, pm.MaxOutput})
		}
	}
	for _, id := range ids {
		if matched[id] {
			continue
		}
		r.ExtraTotal++
		if len(r.Extra) < MaxExtra {
			r.Extra = append(r.Extra, Extra{ID: id, ContextLength: byID[id].ContextLength})
		}
	}
	sort.Slice(r.Missing, func(i, j int) bool {
		if r.Missing[i].Model != r.Missing[j].Model {
			return r.Missing[i].Model < r.Missing[j].Model
		}
		return r.Missing[i].Priority < r.Missing[j].Priority
	})
	return r
}
