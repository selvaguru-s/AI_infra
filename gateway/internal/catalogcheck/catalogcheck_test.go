package catalogcheck

import (
	"fmt"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func list(ids ...string) providers.ModelList {
	var l providers.ModelList
	for _, id := range ids {
		l.Models = append(l.Models, providers.ProviderModel{ID: id})
	}
	return l
}

func TestExactMissingAndExtra(t *testing.T) {
	r := Compare("openai", []Route{{Model: "gpt-5", ProviderModelID: "gpt-5", Priority: 1}, {Model: "gpt-5-nano", ProviderModelID: "gpt-5-nano", Priority: 1}, {Model: "old", ProviderModelID: "gpt-3-gone", Priority: 2}},
		list("gpt-5", "gpt-5-nano", "brand-new", "another-new"))
	if r.Status != "ok" || r.Listed != 4 || r.Checked != 3 {
		t.Fatalf("%+v", r)
	}
	if len(r.Missing) != 1 || r.Missing[0].ProviderModelID != "gpt-3-gone" || r.Missing[0].Model != "old" || r.Missing[0].Priority != 2 {
		t.Errorf("missing: %+v", r.Missing)
	}
	if r.ExtraTotal != 2 || len(r.Extra) != 2 || r.Extra[0].ID != "another-new" || r.Extra[1].ID != "brand-new" {
		t.Errorf("extra (sorted): %+v", r.Extra)
	}
	if len(r.FoundAs) != 0 || len(r.Differs) != 0 {
		t.Errorf("nothing else to report: %+v %+v", r.FoundAs, r.Differs)
	}
}

func TestDatedVariantIsNotBroken(t *testing.T) {
	r := Compare("anthropic", []Route{{Model: "claude-sonnet-5-5", ProviderModelID: "claude-sonnet-5-5", Priority: 1}, {Model: "g", ProviderModelID: "gpt-5", Priority: 1}},
		list("claude-sonnet-5-5-20260101", "gpt-5-2025-08-07", "gpt-5-mini", "gpt-5-turbo-preview"))
	if len(r.Missing) != 0 {
		t.Fatalf("a dated version is a match: %+v", r.Missing)
	}
	if len(r.FoundAs) != 2 {
		t.Fatalf("found_as: %+v", r.FoundAs)
	}
	got := map[string]string{}
	for _, f := range r.FoundAs {
		got[f.ProviderModelID] = f.FoundAs
	}
	if got["claude-sonnet-5-5"] != "claude-sonnet-5-5-20260101" || got["gpt-5"] != "gpt-5-2025-08-07" {
		t.Errorf("%v", got)
	}
	// "gpt-5-mini" and "gpt-5-turbo-preview" are DIFFERENT models, not dated versions of gpt-5: they are extras
	if r.ExtraTotal != 2 || r.Extra[0].ID != "gpt-5-mini" || r.Extra[1].ID != "gpt-5-turbo-preview" {
		t.Errorf("extras: %+v", r.Extra)
	}
	// the dated id used for a match is not also listed as extra
	for _, e := range r.Extra {
		if e.ID == "gpt-5-2025-08-07" {
			t.Error("a matched dated id must not be an extra")
		}
	}
	for _, id := range []string{"2025-08-07", "20250807"} {
		if !datedVariant("gpt-5", "gpt-5-"+id) {
			t.Errorf("%s should be a date suffix", id)
		}
	}
	for _, id := range []string{"mini", "0613", "2025", "latest", "2025-8-7", ""} {
		if datedVariant("gpt-5", "gpt-5-"+id) {
			t.Errorf("%q must NOT be a date suffix", id)
		}
	}
}

func TestBedrockRegionPrefixIsPartOfTheId(t *testing.T) {
	ours := []Route{{Model: "claude-sonnet-5-5", ProviderModelID: "us.anthropic.claude-sonnet-5-5-v1:0", Priority: 2}}
	// the foundation model exists, but our route uses the US inference profile, which is NOT listed: that route is broken
	r := Compare("bedrock", ours, list("anthropic.claude-sonnet-5-5-v1:0", "eu.anthropic.claude-sonnet-5-5-v1:0"))
	if len(r.Missing) != 1 || r.ExtraTotal != 2 {
		t.Errorf("us. profile missing, the other two are extras: %+v", r)
	}
	r = Compare("bedrock", ours, list("us.anthropic.claude-sonnet-5-5-v1:0"))
	if len(r.Missing) != 0 || r.ExtraTotal != 0 {
		t.Errorf("exact match: %+v", r)
	}
}

func TestSizesThatDifferAreReportedOnlyWhenBothSidesKnowThem(t *testing.T) {
	l := providers.ModelList{Models: []providers.ProviderModel{{ID: "a", ContextLength: 1000000, MaxOutput: 8192}, {ID: "b", ContextLength: 0, MaxOutput: 0}, {ID: "c", ContextLength: 200000, MaxOutput: 64000}}}
	r := Compare("google", []Route{
		{Model: "a", ProviderModelID: "a", ContextLength: 1048576, MaxOutput: 8192},
		{Model: "b", ProviderModelID: "b", ContextLength: 200000, MaxOutput: 4096}, // the provider reports nothing: no finding
		{Model: "c", ProviderModelID: "c", ContextLength: 200000, MaxOutput: 0},    // we do not know our own output limit: no finding
	}, l)
	if len(r.Differs) != 1 || r.Differs[0] != (Differs{"a", "a", "context", 1048576, 1000000}) {
		t.Errorf("%+v", r.Differs)
	}
}

func TestExtrasAreCappedButCounted(t *testing.T) {
	var ids []string
	for i := 0; i < 120; i++ {
		ids = append(ids, fmt.Sprintf("m-%03d", i))
	}
	r := Compare("openai", nil, list(ids...))
	if r.ExtraTotal != 120 || len(r.Extra) != MaxExtra || r.Extra[0].ID != "m-000" {
		t.Errorf("total=%d shown=%d first=%v", r.ExtraTotal, len(r.Extra), r.Extra[0])
	}
}

func TestEmptyListsAndNotesAndDuplicates(t *testing.T) {
	r := Compare("google", []Route{{Model: "x", ProviderModelID: "x"}}, providers.ModelList{Notes: []string{"a note"}})
	if len(r.Missing) != 1 || len(r.Notes) != 1 || r.Listed != 0 || r.Extra == nil || r.FoundAs == nil || r.Differs == nil || r.Missing == nil {
		t.Errorf("lists are never nil (JSON [] not null): %+v", r)
	}
	r = Compare("openai", []Route{{Model: "x", ProviderModelID: "x"}}, list("x", "x", "x"))
	if len(r.Missing) != 0 || r.ExtraTotal != 0 {
		t.Errorf("duplicates in the provider's list: %+v", r)
	}
}
