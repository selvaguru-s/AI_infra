package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func sp(s string) *string { return &s }

func route(provider, pmid string, prio int, enabled bool) Route {
	return Route{Provider: provider, ProviderModelID: pmid, Priority: prio, Enabled: enabled, InputPrice: 1, OutputPrice: 2}
}

func rows() []Model {
	return []Model{
		{ID: "m1", PublicName: "claude-sonnet-5-5", Enabled: true, ContextLength: 200000,
			Aliases: []aliasRow{{Alias: "claude-sonnet-5.5"}},
			// deliberately unsorted, with a disabled route in the middle
			RawRoutes: []Route{route("openrouter", "anthropic/claude-sonnet-5-5", 3, true), route("anthropic", "claude-sonnet-5-5", 1, true), route("bedrock", "x", 2, false)}},
		{ID: "m2", PublicName: "gemini-2.5-pro", Enabled: true, RawRoutes: []Route{route("google", "gemini-2.5-pro", 1, true)}},
		{ID: "m3", PublicName: "old-model", Enabled: false, RawRoutes: []Route{route("x", "y", 1, true)}},
		{ID: "m4", PublicName: "org/a-private-v1", OwnerOrgID: sp("org-a"), Enabled: true, RawRoutes: []Route{route("together", "t/a", 1, true)}},
		{ID: "m5", PublicName: "org/a-private-v1", OwnerOrgID: sp("org-b"), Enabled: true, RawRoutes: []Route{route("together", "t/b", 1, true)}},
	}
}

func TestResolveRoutesAreOrderedAndFiltered(t *testing.T) {
	s := Build(rows(), time.Now())
	m, ok := s.Resolve("org-x", "claude-sonnet-5-5")
	if !ok {
		t.Fatal("model not found")
	}
	if len(m.Routes) != 2 || m.Routes[0].Provider != "anthropic" || m.Routes[1].Provider != "openrouter" {
		t.Fatalf("want [anthropic, openrouter] (priority order, disabled dropped), got %+v", m.Routes)
	}
}

func TestAliasesAndExactNames(t *testing.T) {
	s := Build(rows(), time.Now())
	m, ok := s.Resolve("o", "claude-sonnet-5.5")
	if !ok || m.PublicName != "claude-sonnet-5-5" {
		t.Fatalf("dotted alias should resolve to the dashed canonical model, got %v %v", m, ok)
	}
	if m, ok := s.Resolve("o", "gemini-2.5-pro"); !ok || m.PublicName != "gemini-2.5-pro" {
		t.Fatal("canonical names containing dots must still resolve exactly")
	}
	for _, name := range []string{"nope", "", "CLAUDE-SONNET-5-5", "claude-sonnet-5-5 "} {
		if _, ok := s.Resolve("o", name); ok {
			t.Errorf("%q should not resolve", name)
		}
	}
}

func TestDisabledModelsAreInvisible(t *testing.T) {
	s := Build(rows(), time.Now())
	if _, ok := s.Resolve("o", "old-model"); ok {
		t.Fatal("disabled model must not resolve")
	}
	if s.Count != 4 {
		t.Fatalf("count %d, want 4 enabled", s.Count)
	}
}

func TestTenantModelsAreScopedToTheirOrg(t *testing.T) {
	s := Build(rows(), time.Now())
	a, _ := s.Resolve("org-a", "org/a-private-v1")
	b, _ := s.Resolve("org-b", "org/a-private-v1")
	if a == nil || b == nil || a.Routes[0].ProviderModelID != "t/a" || b.Routes[0].ProviderModelID != "t/b" {
		t.Fatalf("same name must resolve per tenant: %+v %+v", a, b)
	}
	if _, ok := s.Resolve("org-c", "org/a-private-v1"); ok {
		t.Fatal("another tenant must not see a tenant-owned model")
	}
	for _, m := range s.PublicModels() {
		if m.OwnerOrgID != nil {
			t.Fatal("PublicModels leaked a tenant model")
		}
	}
}

func TestTenantModelBeatsPublicWithSameName(t *testing.T) {
	r := append(rows(), Model{ID: "m6", PublicName: "gemini-2.5-pro", OwnerOrgID: sp("org-a"), Enabled: true, RawRoutes: []Route{route("together", "mine", 1, true)}})
	s := Build(r, time.Now())
	if m, _ := s.Resolve("org-a", "gemini-2.5-pro"); m.Routes[0].ProviderModelID != "mine" {
		t.Fatal("tenant's own model should take precedence")
	}
	if m, _ := s.Resolve("org-b", "gemini-2.5-pro"); m.Routes[0].Provider != "google" {
		t.Fatal("other tenants still get the public model")
	}
}

func TestAliasShadowingARealModelIsIgnored(t *testing.T) {
	r := []Model{
		{ID: "a", PublicName: "gpt-5", Enabled: true},
		{ID: "b", PublicName: "other", Enabled: true, Aliases: []aliasRow{{Alias: "gpt-5"}}},
	}
	s := Build(r, time.Now())
	if m, _ := s.Resolve("o", "gpt-5"); m.ID != "a" {
		t.Fatal("exact model name must beat an alias")
	}
}

func TestNilSnapshotIsSafe(t *testing.T) {
	var s *Snapshot
	if _, ok := s.Resolve("o", "x"); ok {
		t.Fatal("nil snapshot resolves nothing")
	}
}

// ---------- manager ----------

type fakeSource struct {
	rows  []Model
	err   error
	calls atomic.Int32
}

func (f *fakeSource) FetchAll(ctx context.Context) ([]Model, error) {
	f.calls.Add(1)
	return f.rows, f.err
}

func newMgr(t *testing.T, src Source) (*Manager, *miniredis.Miniredis) {
	mr := miniredis.RunT(t)
	return NewManager(redis.NewClient(&redis.Options{Addr: mr.Addr()}), src, time.Hour), mr
}

func TestManagerLoadsAndMirrorsToRedis(t *testing.T) {
	m, mr := newMgr(t, &fakeSource{rows: rows()})
	if m.Current() != nil {
		t.Fatal("no snapshot before Load")
	}
	if err := m.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got, ok := m.Resolve("o", "claude-sonnet-5.5"); !ok || got.Routes[0].Provider != "anthropic" {
		t.Fatalf("resolve after load failed: %v %v", got, ok)
	}
	if !mr.Exists(redisKey) {
		t.Fatal("snapshot should be mirrored to Redis")
	}
}

func TestStartupFallsBackToRedisCopyWhenSupabaseDown(t *testing.T) {
	src := &fakeSource{rows: rows()}
	m1, mr := newMgr(t, src)
	if err := m1.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	// a second gateway instance starts while Supabase is down
	down := &fakeSource{err: errors.New("supabase down")}
	m2 := NewManager(redis.NewClient(&redis.Options{Addr: mr.Addr()}), down, time.Hour)
	if err := m2.Load(context.Background()); err != nil {
		t.Fatalf("should start from the Redis copy: %v", err)
	}
	if _, ok := m2.Resolve("o", "gemini-2.5-pro"); !ok {
		t.Fatal("redis-loaded catalog should resolve models")
	}
}

func TestColdStartWithEverythingDownFails(t *testing.T) {
	m, _ := newMgr(t, &fakeSource{err: errors.New("down")})
	if err := m.Load(context.Background()); err == nil {
		t.Fatal("expected an error with no source and no cache")
	}
}

func TestRefreshFailureKeepsPreviousSnapshot(t *testing.T) {
	src := &fakeSource{rows: rows()}
	m, _ := newMgr(t, src)
	m.Load(context.Background())
	src.err = errors.New("down")
	if err := m.refresh(context.Background()); err == nil {
		t.Fatal("refresh should report the failure")
	}
	if _, ok := m.Resolve("o", "gemini-2.5-pro"); !ok {
		t.Fatal("previous snapshot must stay active after a failed refresh")
	}
}

func TestEmptyCatalogDoesNotReplacePopulatedOne(t *testing.T) {
	src := &fakeSource{rows: rows()}
	m, _ := newMgr(t, src)
	m.Load(context.Background())
	src.rows = nil
	if err := m.refresh(context.Background()); err == nil {
		t.Fatal("an empty catalog from the source must be rejected")
	}
	if m.Current().Count == 0 {
		t.Fatal("snapshot was wiped")
	}
}

func TestRefreshPicksUpPriceAndRouteChanges(t *testing.T) {
	src := &fakeSource{rows: rows()}
	m, _ := newMgr(t, src)
	m.Load(context.Background())
	changed := rows()
	changed[1].RawRoutes = []Route{route("openrouter", "google/gemini-2.5-pro", 1, true), route("google", "gemini-2.5-pro", 2, true)}
	src.rows = changed
	if err := m.refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	got, _ := m.Resolve("o", "gemini-2.5-pro")
	if got.Routes[0].Provider != "openrouter" {
		t.Fatalf("route order change not picked up: %+v", got.Routes)
	}
}

// ---------- Supabase source ----------

func TestSupabaseSourceDecodesEmbeddedRowsAndPaginates(t *testing.T) {
	var offsets []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("apikey") != "sb_secret_x" {
			t.Errorf("bad key on %s: %s", r.URL.Path, r.Header.Get("apikey"))
		}
		if r.URL.Path == "/rest/v1/providers" { // switched-off providers (catalog admin): none in this test
			if r.URL.Query().Get("enabled") != "eq.false" {
				t.Errorf("providers must be asked for the switched-off ones: %s", r.URL.RawQuery)
			}
			w.Write([]byte("[]"))
			return
		}
		if r.URL.Path != "/rest/v1/models" {
			t.Errorf("bad request %s", r.URL.Path)
		}
		off := r.URL.Query().Get("offset")
		offsets = append(offsets, off)
		n := 3
		if off == "0" {
			n = pageSize // full page => the client must ask for another
		}
		page := make([]map[string]any, n)
		for i := range page {
			page[i] = map[string]any{"id": fmt.Sprintf("%s-%d", off, i), "public_name": fmt.Sprintf("m-%s-%d", off, i), "owner_org_id": nil,
				"display_name": "M", "family": "f", "capabilities": map[string]any{"chat": true, "tools": true}, "context_length": 1000,
				"max_output_tokens": nil, "enabled": true, "model_aliases": []map[string]string{{"alias": fmt.Sprintf("a-%s-%d", off, i)}},
				"model_routes": []map[string]any{{"provider": "openai", "provider_model_id": "gpt-5", "priority": 1, "input_price": 1.25,
					"output_price": 10, "cached_input_price": nil, "region": "global", "trains_on_data": false, "enabled": true, "verified_at": nil}}}
		}
		json.NewEncoder(w).Encode(page)
	}))
	defer srv.Close()
	got, err := NewSupabaseSource(srv.URL, "sb_secret_x").FetchAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != pageSize+3 || len(offsets) != 2 || offsets[1] != fmt.Sprint(pageSize) {
		t.Fatalf("pagination wrong: %d rows, offsets %v", len(got), offsets)
	}
	m := got[0]
	if !m.Capabilities.Chat || !m.Capabilities.Tools || m.RawRoutes[0].InputPrice != 1.25 || m.Aliases[0].Alias != "a-0-0" {
		t.Fatalf("bad decode: %+v", m)
	}
}

func TestSupabaseSourceErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		w.Write([]byte(`{"message":"Invalid API key"}`))
	}))
	defer srv.Close()
	if _, err := NewSupabaseSource(srv.URL, "k").FetchAll(context.Background()); err == nil {
		t.Fatal("401 must surface as an error")
	}
}

func TestModelsForListsPublicPlusOwnSorted(t *testing.T) {
	s := Build(rows(), time.Now())
	names := func(org string) []string {
		var out []string
		for _, m := range s.ModelsFor(org) {
			out = append(out, m.PublicName)
		}
		return out
	}
	if got := names("org-a"); len(got) != 3 || got[0] != "claude-sonnet-5-5" || got[1] != "gemini-2.5-pro" || got[2] != "org/a-private-v1" {
		t.Fatalf("org-a sees public + its own, sorted, without disabled models: %v", got)
	}
	if got := names("org-zzz"); len(got) != 2 {
		t.Fatalf("an org with no private models sees only public ones: %v", got)
	}
	var nilSnap *Snapshot
	if nilSnap.ModelsFor("x") != nil {
		t.Fatal("nil snapshot lists nothing")
	}
}

// Catalog admin: a switched-off alias is ignored, and the routes of a switched-off provider are not served.
func TestSwitchedOffAliasAndProviderAreIgnored(t *testing.T) {
	off := false
	on := true
	rows := []Model{{ID: "a", PublicName: "gpt-x", Enabled: true,
		Aliases:   []aliasRow{{Alias: "gpt-old", Enabled: &off}, {Alias: "gpt-new", Enabled: &on}, {Alias: "gpt-legacy"}},
		RawRoutes: []Route{{Provider: "azure-openai", ProviderModelID: "d", Priority: 1, Enabled: true}, {Provider: "openai", ProviderModelID: "o", Priority: 2, Enabled: true}, {Provider: "bedrock", ProviderModelID: "b", Priority: 3, Enabled: true}}}}
	rows = DropDisabledProviders(rows, map[string]bool{"azure-openai": true})
	snap := Build(rows, time.Now())
	if _, ok := snap.Resolve("", "gpt-old"); ok {
		t.Error("a switched-off alias must not resolve")
	}
	for _, name := range []string{"gpt-new", "gpt-legacy", "gpt-x"} {
		if _, ok := snap.Resolve("", name); !ok {
			t.Errorf("%s should resolve (an alias without the flag counts as on)", name)
		}
	}
	m, _ := snap.Resolve("", "gpt-x")
	if len(m.Routes) != 2 || m.Routes[0].Provider != "openai" || m.Routes[1].Provider != "bedrock" {
		t.Errorf("routes of the switched-off provider are gone, the order of the rest is kept: %+v", m.Routes)
	}
	if got := DropDisabledProviders([]Model{{PublicName: "z", RawRoutes: []Route{{Provider: "openai"}}}}, nil); len(got[0].RawRoutes) != 1 {
		t.Error("with nothing switched off nothing changes")
	}
	// a model whose only provider is off has no route left (it cannot be served), but it is not an error
	only := DropDisabledProviders([]Model{{ID: "q", PublicName: "only-azure", Enabled: true, RawRoutes: []Route{{Provider: "azure-openai", Priority: 1, Enabled: true}}}}, map[string]bool{"azure-openai": true})
	if m, ok := Build(only, time.Now()).Resolve("", "only-azure"); !ok || len(m.Routes) != 0 {
		t.Errorf("model without routes: %+v %v", m, ok)
	}
}

// The real source asks which providers are switched off and drops their routes; a failing providers call fails the refresh (the old snapshot stays).
func TestSupabaseSourceDropsSwitchedOffProviders(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rest/v1/providers":
			w.Write([]byte(`[{"id":"azure-openai"}]`))
		case "/rest/v1/models":
			w.Write([]byte(`[{"id":"a","public_name":"gpt-x","display_name":"X","capabilities":{"chat":true},"context_length":1000,"enabled":true,
				"model_aliases":[{"alias":"gpt-old","enabled":false},{"alias":"gpt-new","enabled":true}],
				"model_routes":[{"provider":"azure-openai","provider_model_id":"d","priority":1,"input_price":1,"output_price":2,"enabled":true},
				                {"provider":"openai","provider_model_id":"o","priority":2,"input_price":1,"output_price":2,"enabled":true}]}]`))
		}
	}))
	defer srv.Close()
	got, err := NewSupabaseSource(srv.URL, "k").FetchAll(context.Background())
	if err != nil || len(got) != 1 || len(got[0].RawRoutes) != 1 || got[0].RawRoutes[0].Provider != "openai" {
		t.Fatalf("routes of the switched-off provider must be dropped: %+v %v", got, err)
	}
	snap := Build(got, time.Now())
	if _, ok := snap.Resolve("", "gpt-old"); ok {
		t.Error("the switched-off alias resolved")
	}
	if _, ok := snap.Resolve("", "gpt-new"); !ok {
		t.Error("the enabled alias should resolve")
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/rest/v1/providers" {
			w.WriteHeader(500)
			return
		}
		w.Write([]byte("[]"))
	}))
	defer bad.Close()
	if _, err := NewSupabaseSource(bad.URL, "k").FetchAll(context.Background()); err == nil {
		t.Error("if the providers cannot be read the refresh must fail, never serve a switched-off provider by accident")
	}
}

func TestAzureProvidersAsksForAdapterAzureAndReturnsTheIDs(t *testing.T) {
	var gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.RawQuery
		if r.URL.Path != "/rest/v1/providers" || r.Header.Get("apikey") != "sb_secret_x" {
			w.WriteHeader(404)
			return
		}
		w.Write([]byte(`[{"id":"azure-openai"},{"id":"azure-eastus2"}]`))
	}))
	defer srv.Close()
	ids, err := NewSupabaseSource(srv.URL, "sb_secret_x").AzureProviders(context.Background())
	if err != nil || len(ids) != 2 || ids[1] != "azure-eastus2" || !strings.Contains(gotQuery, "adapter=eq.azure") {
		t.Fatalf("%v %v query=%q", ids, err, gotQuery)
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) }))
	defer bad.Close()
	if _, err := NewSupabaseSource(bad.URL, "k").AzureProviders(context.Background()); err == nil {
		t.Error("a failing provider list must be an error, so the caller keeps what it has")
	}
}

func TestSelfHostProvidersAsksForAdapterSelfhostAndReturnsTheIDs(t *testing.T) {
	var gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery = r.URL.RawQuery
		if r.URL.Path != "/rest/v1/providers" || r.Header.Get("apikey") != "sb_secret_x" {
			w.WriteHeader(404)
			return
		}
		w.Write([]byte(`[{"id":"selfhost-gpu1"}]`))
	}))
	defer srv.Close()
	ids, err := NewSupabaseSource(srv.URL, "sb_secret_x").SelfHostProviders(context.Background())
	if err != nil || len(ids) != 1 || ids[0] != "selfhost-gpu1" || !strings.Contains(gotQuery, "adapter=eq.selfhost") {
		t.Fatalf("%v %v query=%q", ids, err, gotQuery)
	}
}

func TestEffectiveKind(t *testing.T) {
	for _, c := range []struct {
		m    Model
		want string
	}{
		{Model{Kind: "image"}, "image"},
		{Model{Kind: "embeddings"}, "embeddings"},
		{Model{Capabilities: Capabilities{Chat: true}}, "chat"},
		{Model{Capabilities: Capabilities{Embeddings: true}}, "embeddings"}, // an older row: embeds and cannot chat
		{Model{Capabilities: Capabilities{Embeddings: true, Chat: true}}, "chat"},
		{Model{Kind: "chat", Capabilities: Capabilities{Embeddings: true}}, "embeddings"}, // the column default on a model that only embeds
		{Model{Kind: "image", Capabilities: Capabilities{Embeddings: true}}, "image"},     // an explicit non-chat kind always wins
		{Model{}, "chat"},
	} {
		if got := c.m.EffectiveKind(); got != c.want {
			t.Errorf("%+v: got %q want %q", c.m, got, c.want)
		}
	}
}

func TestModelReadsItsFallbackModel(t *testing.T) {
	var m Model
	if err := json.Unmarshal([]byte(`{"id":"1","public_name":"my-bot-v1","fallback_model":"gpt-5-mini","context_length":8192}`), &m); err != nil || m.FallbackModel != "gpt-5-mini" {
		t.Fatalf("%v %+v", err, m)
	}
	var plain Model
	json.Unmarshal([]byte(`{"id":"2","public_name":"gpt-5-mini","fallback_model":null}`), &plain)
	if plain.FallbackModel != "" {
		t.Errorf("a public model has no fallback: %q", plain.FallbackModel)
	}
}

func TestUnreleasedOwnModelsAreOnlyInThePreview(t *testing.T) {
	org, other := "org-a", "org-b"
	no, yes := false, true
	snap := Build([]Model{
		{PublicName: "pub", Enabled: true},
		{PublicName: "mine-v1", OwnerOrgID: &org, Enabled: true, Released: &no},
		{PublicName: "live-v1", OwnerOrgID: &org, Enabled: true, Released: &yes},
		{PublicName: "old-v1", OwnerOrgID: &org, Enabled: true}, // an older row without the column counts as released
		{PublicName: "off-v1", OwnerOrgID: &org, Enabled: false, Released: &no},
		{PublicName: "pub-unreleased", Enabled: true, Released: &no}, // a public model is never unreleased: it is just not served
	}, time.Now())
	if _, ok := snap.Resolve(org, "mine-v1"); ok {
		t.Error("an unreleased model is not found by a normal lookup")
	}
	if m, ok := snap.ResolvePreview(org, "mine-v1"); !ok || m.PublicName != "mine-v1" {
		t.Error("its own org's eval key finds it")
	}
	if _, ok := snap.ResolvePreview(other, "mine-v1"); ok {
		t.Error("another org never finds it")
	}
	for _, name := range []string{"live-v1", "old-v1", "pub"} {
		if _, ok := snap.Resolve(org, name); !ok {
			t.Errorf("%s is served normally", name)
		}
	}
	for _, name := range []string{"off-v1", "pub-unreleased"} {
		if _, ok := snap.ResolvePreview(org, name); ok {
			t.Errorf("%s is not served at all", name)
		}
	}
	for _, m := range snap.ModelsFor(org) {
		if m.PublicName == "mine-v1" || m.PublicName == "pub-unreleased" {
			t.Errorf("%s must not be listed", m.PublicName)
		}
	}
	if snap.Count != 3 {
		t.Errorf("count %d: only released, enabled models count", snap.Count)
	}
	var nilSnap *Snapshot
	if _, ok := nilSnap.ResolvePreview(org, "x"); ok {
		t.Error("a nil snapshot finds nothing")
	}
}
