package providers

import (
	"context"
	"sync"
	"testing"
)

type namedProv struct{ name string }

func (n namedProv) Name() string { return n.name }
func (n namedProv) Chat(context.Context, ChatCall) (*ChatResult, error) {
	return nil, nil
}
func (n namedProv) ChatStream(context.Context, ChatCall) (ChatStream, error) { return nil, nil }

func TestAzureSetAlwaysHasThePrimaryAndMapsToOneTenantKey(t *testing.T) {
	s := NewAzureSet("azure-eastus2")
	for _, id := range []string{"azure-openai", "azure-eastus2"} {
		if !s.Has(id) || s.BYOKProvider(id) != "azure-openai" {
			t.Errorf("%s must share the tenant's azure-openai key", id)
		}
	}
	if s.Has("openai") || s.BYOKProvider("openai") != "openai" {
		t.Error("another provider keeps its own key")
	}
	s.Set(nil)
	if s.Has("azure-eastus2") || !s.Has("azure-openai") {
		t.Error("Set replaces the ids but the primary stays")
	}
	var nilSet *AzureSet
	if !nilSet.Has("azure-openai") || nilSet.BYOKProvider("azure-openai") != "azure-openai" || nilSet.BYOKProvider("x") != "x" {
		t.Error("a nil set behaves like the primary only")
	}
}

func TestSyncAzureRegistersNewResourcesOnceAndKeepsExisting(t *testing.T) {
	reg := NewRegistry(namedProv{"azure-openai"})
	set := NewAzureSet()
	built := 0
	build := func(name string) Provider { built++; return namedProv{name} }
	added := SyncAzure(reg, set, []string{"azure-openai", "azure-swedencentral"}, build)
	if len(added) != 1 || added[0] != "azure-swedencentral" || reg.Get("azure-swedencentral") == nil || built != 1 {
		t.Fatalf("added=%v built=%d", added, built)
	}
	if added = SyncAzure(reg, set, []string{"azure-swedencentral"}, build); len(added) != 0 || built != 1 {
		t.Errorf("second sync must add and build nothing: %v built=%d", added, built)
	}
	// a failed refresh passes nothing: handled by the caller, but an empty list must not remove adapters
	SyncAzure(reg, set, nil, build)
	if reg.Get("azure-swedencentral") == nil {
		t.Error("a registered adapter is never removed (its routes simply disappear from the catalog)")
	}
	if reg.Register(namedProv{"azure-openai"}) {
		t.Error("an adapter name can be registered only once")
	}
}

func TestRegistryIsSafeForConcurrentRegisterAndGet(t *testing.T) {
	reg := NewRegistry()
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(2)
		go func(i int) { defer wg.Done(); reg.Register(namedProv{"azure-" + string(rune('a'+i))}) }(i)
		go func(i int) { defer wg.Done(); _ = reg.Get("azure-" + string(rune('a'+i))) }(i)
	}
	wg.Wait()
}

func TestAzureRoutesUseTheTenantsSingleAzureKeyButOurOwnPerResourceKeys(t *testing.T) {
	plat := fakePlatform{"azure-openai": "OURS-a", "azure-eastus2": "OURS-b"}
	byok := fakeBYOK{keys: map[string]string{"azure-openai": "THEIRS-azure"}}
	r := &Resolver{Platform: plat, BYOK: byok, Azure: NewAzureSet("azure-eastus2")}
	cases := []struct{ name, mode, provider, want string }{
		{"byok: the tenant's one key serves resource A", "byok", "azure-openai", "byok:THEIRS-azure"},
		{"byok: and resource B", "byok", "azure-eastus2", "byok:THEIRS-azure"},
		{"platform: our own key per resource A", "platform", "azure-openai", "platform:OURS-a"},
		{"platform: our own key per resource B", "platform", "azure-eastus2", "platform:OURS-b"},
		{"hybrid: theirs", "hybrid", "azure-eastus2", "byok:THEIRS-azure"},
		{"byok for an Azure id the set does not know is refused", "byok", "azure-westus", ""},
	}
	for _, c := range cases {
		if got := keysOf(r.Resolve(context.Background(), Tenant{OrgID: "o", Mode: c.mode}, c.provider)); got != c.want {
			t.Errorf("%s: got %q want %q", c.name, got, c.want)
		}
	}
	// opt-in fallback after a tenant key: OUR key of that very resource
	got := keysOf(r.Resolve(context.Background(), Tenant{OrgID: "o", Mode: "byok", ByokFallback: true}, "azure-eastus2"))
	if got != "byok:THEIRS-azure,platform:OURS-b" {
		t.Errorf("fallback: %q", got)
	}
}
