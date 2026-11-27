package server

import (
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/billing"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// a self-hosted server: its route prices are final (the customer's accepted quote), like openai.NewSelfHost
type selfProv struct{ *credProvider }

func (selfProv) FinalPrice() bool { return true }

// A customer's own model (Phase 5, F12): it is served by the self-hosted server at its quoted price with no markup; when the server fails the public model
// it replaces answers instead, at that model's normal price (markup included); an org that is not its owner cannot reach it.
func ownModelEnv(t *testing.T, c *capSink) (bEnv, *credProvider) {
	t.Helper()
	sh := &credProvider{name: "selfhost-gpu", fails: map[string]error{}}
	org := "org-1"
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.Billing.Enforced = true }), func(d *Deps) {
		d.RequestLog = append(d.RequestLog, c)
		d.Providers = providers.NewRegistry(d.Providers.Get("openai"), selfProv{sh})
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o", "selfhost-gpu": "k-s"}, SelfHost: providers.NewSelfHostSet("selfhost-gpu")}
		m := d.Models.(fakeModels)
		m["my-bot-v1"] = &catalog.Model{PublicName: "my-bot-v1", OwnerOrgID: &org, FallbackModel: "gpt-x", Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
			{Provider: "selfhost-gpu", ProviderModelID: "my-bot-v1", Priority: 1, Enabled: true, InputPrice: 0.5, OutputPrice: 1}}}
	})
	return e, sh
}

func TestOwnModelIsBilledAtItsQuotedPriceWithNoMarkup(t *testing.T) {
	c := &capSink{}
	e, sh := ownModelEnv(t, c)
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"my-bot-v1","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	if rec.Code != 200 || rec.Header().Get("x-gateway-provider") != "selfhost-gpu" || rec.Header().Get("x-model-used") != "my-bot-v1" {
		t.Fatalf("%d %v %s", rec.Code, rec.Header(), rec.Body.String())
	}
	r := c.all()[0]
	// 10 prompt tokens x $0.50 + 5 completion tokens x $1.00 per 1M = 10 micro-dollars, charged as they are
	if r.Model != "my-bot-v1" || r.CostUSD != 0.00001 || r.BilledUSD != 0.00001 {
		t.Fatalf("an own model is final-priced: cost %v billed %v (%+v)", r.CostUSD, r.BilledUSD, r)
	}
	if sh.keys() == "" {
		t.Fatal("the self-hosted server was called with the platform key")
	}
}

func TestOwnModelFallsBackToTheModelItReplacesAtThatModelsPrice(t *testing.T) {
	c := &capSink{}
	e, sh := ownModelEnv(t, c)
	sh.fails["k-s"] = &providers.Error{Provider: "selfhost-gpu", Kind: providers.KindServer, Status: 503, Message: "gpu down"}
	rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"my-bot-v1","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	h := rec.Header()
	if rec.Code != 200 || h.Get("x-model-used") != "gpt-x" || h.Get("x-gateway-provider") != "openai" || h.Get("x-gateway-route-trail") != "selfhost-gpu=server_error,openai=ok" {
		t.Fatalf("fallback: %d %v %s", rec.Code, h, rec.Body.String())
	}
	r := c.all()[len(c.all())-1]
	// gpt-x costs (10 x 2 + 5 x 10) / 1e6 = 70 micro-dollars; the public price carries the 5% markup: 74
	if r.Model != "gpt-x" || r.CostUSD != 0.00007 || r.BilledUSD != 0.000074 {
		t.Fatalf("billed at the replaced model's normal price: %+v", r)
	}
}

func TestOwnModelWithoutAFallbackJustFails(t *testing.T) {
	sh := &credProvider{name: "selfhost-gpu", fails: map[string]error{"k-s": &providers.Error{Provider: "selfhost-gpu", Kind: providers.KindServer, Status: 503, Message: "down"}}}
	org := "org-1"
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		d.Providers = providers.NewRegistry(d.Providers.Get("openai"), selfProv{sh})
		d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o", "selfhost-gpu": "k-s"}, SelfHost: providers.NewSelfHostSet("selfhost-gpu")}
		d.Models.(fakeModels)["lone-v1"] = &catalog.Model{PublicName: "lone-v1", OwnerOrgID: &org, Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{
			{Provider: "selfhost-gpu", ProviderModelID: "lone-v1", Priority: 1, Enabled: true, InputPrice: 1, OutputPrice: 1}}}
	})
	if rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"lone-v1","messages":[{"role":"user","content":"hi"}]}`, nil, ""); rec.Code == 200 {
		t.Fatal("no fallback model, no answer")
	}
}

func TestFinalPriceOnlyForRoutesThatSayIt(t *testing.T) {
	pr := billing.Pricing{MarkupPct: 5, ByokFeePct: 2}
	plain := routeAttempt{prov: &credProvider{name: "azure-openai"}, source: providers.SourcePlatform}
	own := routeAttempt{prov: selfProv{&credProvider{name: "selfhost-gpu"}}, source: providers.SourcePlatform}
	if billedFor(pr, plain, 1000) != 1050 || billedFor(pr, own, 1000) != 1000 || billedFor(pr, own, 0) != 0 || billedFor(pr, own, -5) != 0 {
		t.Fatalf("plain %d own %d", billedFor(pr, plain, 1000), billedFor(pr, own, 1000))
	}
	byok := routeAttempt{prov: &credProvider{name: "azure-openai"}, source: providers.SourceBYOK}
	if billedFor(pr, byok, 1000) != 20 {
		t.Fatalf("byok keeps the platform fee: %d", billedFor(pr, byok, 1000))
	}
}

// previewModels is the catalog with one unreleased own model, as catalog.Manager serves it: Resolve never finds it, ResolvePreview does for its own org.
type previewModels struct {
	fakeModels
	unreleased map[string]*catalog.Model
}

func (p previewModels) ResolvePreview(org, name string) (*catalog.Model, bool) {
	if m, ok := p.unreleased[name]; ok && m.OwnerOrgID != nil && *m.OwnerOrgID == org {
		return m, true
	}
	return p.Resolve(org, name)
}

// The quality check (Phase 5, F13) runs BEFORE release: an unreleased own model is reachable only with its organization's eval key, and that key is served
// without the fallback model, so the score measures the model itself.
func TestUnreleasedOwnModelIsReachableOnlyByItsOrgsEvalKeyAndWithoutFallback(t *testing.T) {
	for _, tc := range []struct {
		name     string
		purpose  string
		wantCode int
	}{{"a normal key cannot call it", "", 404}, {"the playground key cannot call it", "playground", 404}, {"the eval key can", "eval", 200}} {
		c := &capSink{}
		sh := &credProvider{name: "selfhost-gpu", fails: map[string]error{}}
		org := "org-1"
		e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) { k.SystemPurpose = tc.purpose }), func(d *Deps) {
			d.RequestLog = append(d.RequestLog, c)
			d.Providers = providers.NewRegistry(d.Providers.Get("openai"), selfProv{sh})
			d.Creds = &providers.Resolver{Platform: fakeEnvCreds{"openai": "k-o", "selfhost-gpu": "k-s"}, SelfHost: providers.NewSelfHostSet("selfhost-gpu")}
			no := false
			d.Models = previewModels{fakeModels: d.Models.(fakeModels), unreleased: map[string]*catalog.Model{"my-bot-v1": {PublicName: "my-bot-v1", OwnerOrgID: &org, Released: &no, FallbackModel: "gpt-x",
				Capabilities: catalog.Capabilities{Chat: true}, Routes: []catalog.Route{{Provider: "selfhost-gpu", ProviderModelID: "my-bot-v1", Priority: 1, Enabled: true, InputPrice: 0.5, OutputPrice: 1}}}}}
		})
		rec := call(e.h, "POST", "/v1/chat/completions", `{"model":"my-bot-v1","messages":[{"role":"user","content":"hi"}]}`, nil, "")
		if rec.Code != tc.wantCode {
			t.Fatalf("%s: got %d %s", tc.name, rec.Code, rec.Body.String())
		}
		if tc.wantCode == 200 && rec.Header().Get("x-gateway-provider") != "selfhost-gpu" {
			t.Fatalf("%s: served by %s", tc.name, rec.Header().Get("x-gateway-provider"))
		}
		if tc.purpose == "eval" { // the server fails: the eval key gets an error, not the answer of the model it replaces
			sh.fails["k-s"] = &providers.Error{Provider: "selfhost-gpu", Kind: providers.KindServer, Status: 503, Message: "down"}
			rec = call(e.h, "POST", "/v1/chat/completions", `{"model":"my-bot-v1","messages":[{"role":"user","content":"hi"}]}`, nil, "")
			if rec.Code == 200 {
				t.Fatalf("an evaluation must not be answered by the fallback model: %s", rec.Header().Get("x-model-used"))
			}
		}
	}
}
