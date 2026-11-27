package providers

import (
	"context"
	"testing"
)

func TestSelfHostSet(t *testing.T) {
	s := NewSelfHostSet("selfhost-gpu1")
	if !s.Has("selfhost-gpu1") || s.Has("azure-openai") || s.Has("selfhost-other") {
		t.Fatalf("ids: %v", s.IDs())
	}
	s.Set([]string{"selfhost-gpu2"})
	if s.Has("selfhost-gpu1") || !s.Has("selfhost-gpu2") {
		t.Error("Set replaces the ids")
	}
	var nilSet *SelfHostSet
	if nilSet.Has("selfhost-gpu1") {
		t.Error("a nil set has no self-hosted providers")
	}
}

func TestSyncSelfHostRegistersNewServersOnceAndKeepsExisting(t *testing.T) {
	reg := NewRegistry(namedProv{"azure-openai"})
	set := NewSelfHostSet()
	built := 0
	build := func(name string) Provider { built++; return namedProv{name} }
	added := SyncSelfHost(reg, set, []string{"selfhost-gpu1"}, build)
	if len(added) != 1 || added[0] != "selfhost-gpu1" || reg.Get("selfhost-gpu1") == nil || built != 1 {
		t.Fatalf("added=%v built=%d", added, built)
	}
	if added = SyncSelfHost(reg, set, []string{"selfhost-gpu1"}, build); len(added) != 0 || built != 1 {
		t.Errorf("second sync must add and build nothing: %v built=%d", added, built)
	}
	SyncSelfHost(reg, set, nil, build)
	if reg.Get("selfhost-gpu1") == nil {
		t.Error("a registered adapter is never removed")
	}
}

// Whatever the access mode, a self-hosted server is ours: the platform key is used and a customer's key (even one stored under the same id) never is.
func TestSelfHostAlwaysUsesThePlatformKeyInEveryAccessMode(t *testing.T) {
	plat := fakePlatform{"selfhost-gpu1": "OURS-gpu1", "azure-openai": "OURS-azure"}
	byok := fakeBYOK{keys: map[string]string{"selfhost-gpu1": "THEIRS-gpu1", "azure-openai": "THEIRS-azure"}}
	r := &Resolver{Platform: plat, BYOK: byok, Azure: NewAzureSet(), SelfHost: NewSelfHostSet("selfhost-gpu1")}
	for _, mode := range []string{"", "platform", "byok", "hybrid"} {
		for _, fallback := range []bool{false, true} {
			got := keysOf(r.Resolve(context.Background(), Tenant{OrgID: "o", Mode: mode, ByokFallback: fallback}, "selfhost-gpu1"))
			if got != "platform:OURS-gpu1" {
				t.Errorf("mode %q fallback %v: %s", mode, fallback, got)
			}
		}
	}
	// other providers are unchanged: a byok org still uses its own Azure key
	if got := keysOf(r.Resolve(context.Background(), Tenant{OrgID: "o", Mode: "byok"}, "azure-openai")); got != "byok:THEIRS-azure" {
		t.Errorf("azure in byok mode: %s", got)
	}
	// no platform key configured for the server: nothing to use (never the customer's)
	r2 := &Resolver{Platform: fakePlatform{}, BYOK: byok, SelfHost: NewSelfHostSet("selfhost-gpu1")}
	if got := r2.Resolve(context.Background(), Tenant{OrgID: "o", Mode: "byok", ByokFallback: true}, "selfhost-gpu1"); len(got) != 0 {
		t.Errorf("a self-hosted server without a platform key is unavailable, got %s", keysOf(got))
	}
	// a nil SelfHost keeps the old behaviour
	if got := keysOf((&Resolver{Platform: plat, BYOK: byok}).Resolve(context.Background(), Tenant{OrgID: "o", Mode: "platform"}, "azure-openai")); got != "platform:OURS-azure" {
		t.Errorf("nil SelfHost: %s", got)
	}
}
