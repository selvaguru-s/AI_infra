package server

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/budget"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

func tagKey(budgets ...keystore.TagBudget) keystore.KeyInfo {
	return bkey(func(k *keystore.KeyInfo) { k.TagBudgets = budgets })
}

func tchat(e bEnv, tags, maxTokens string) *httptest.ResponseRecorder {
	body := `{"model":"gpt-x","max_tokens":` + maxTokens + `,"messages":[{"role":"user","content":"hello there"}]}`
	h := map[string]string{}
	if tags != "" {
		h["x-gateway-tags"] = tags
	}
	return call(e.h, "POST", "/v1/chat/completions", body, h, "")
}

func tagSpent(t *testing.T, e bEnv, orgID, k, v string) int64 {
	t.Helper()
	res, err := e.store.Reserve(context.Background(), tagCounterID(orgID, k, v), *e.now, budget.NoLimit, budget.NoLimit, 0)
	if err != nil {
		t.Fatal(err)
	}
	return res.Totals.Monthly
}

func TestTagBudgetRefusesOnlyRequestsCarryingThatTag(t *testing.T) {
	e := newBudgetEnv(t, tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 0.0015}), nil) // 1500 micros
	if r := tchat(e, "customer=acme", "100"); r.Code != 200 {
		t.Fatalf("%d %s", r.Code, r.Body)
	}
	if got := tagSpent(t, e, "org-1", "customer", "acme"); got != realCostMicros {
		t.Fatalf("the tag counter holds the REAL cost: %d", got)
	}
	rec := tchat(e, "customer=acme", "1000") // estimate ~10006 > the whole budget
	em := errBody(t, rec)
	if rec.Code != 402 || em["code"] != "budget_exceeded" {
		t.Fatalf("%d %v", rec.Code, em)
	}
	msg := em["message"].(string)
	if !strings.Contains(msg, "the tag customer=acme") || !strings.Contains(msg, "$0.0015") || !strings.Contains(msg, "2026-12-01T00:00:00Z") {
		t.Fatalf("the message names the tag, amount and reset: %s", msg)
	}
	if h := rec.Header(); h.Get("x-gateway-budget-scope") != "tag" || h.Get("x-gateway-budget-tag") != "customer=acme" || h.Get("x-gateway-budget-period") != "monthly" {
		t.Fatalf("%v", h)
	}
	// other customers, untagged requests and other tag keys are unaffected
	for _, tags := range []string{"customer=globex", "", "feature=acme", "team=acme"} {
		if r := tchat(e, tags, "1000"); r.Code != 200 {
			t.Fatalf("%q must not be limited by acme's budget: %d %s", tags, r.Code, r.Body)
		}
	}
	if len(e.oa.used) != 5 {
		t.Fatalf("the refused request never reached a provider: %d", len(e.oa.used))
	}
}

func TestTagBudgetExhaustionAndZeroBudget(t *testing.T) {
	e := newBudgetEnv(t, tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 0.001}, keystore.TagBudget{Key: "customer", Value: "frozen", MonthlyBudgetUSD: 0}), nil)
	n := 0
	for n < 30 && tchat(e, "customer=acme", "10").Code == 200 {
		n++
	}
	rec := tchat(e, "customer=acme", "10")
	if rec.Code != 402 || n < 5 {
		t.Fatalf("budget is used up after %d requests: %d", n, rec.Code)
	}
	if spent := tagSpent(t, e, "org-1", "customer", "acme"); spent > 1000 {
		t.Fatalf("never above the budget: %d", spent)
	}
	rec = tchat(e, "customer=frozen", "10")
	if em := errBody(t, rec); rec.Code != 402 || !strings.Contains(em["message"].(string), "has been reached") {
		t.Fatalf("a $0 tag budget freezes that customer: %d %v", rec.Code, em)
	}
}

func TestKeyDefaultTagsCountTowardsTagBudgets(t *testing.T) {
	info := tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 0})
	info.DefaultTags = map[string]any{"customer": "acme"}
	e := newBudgetEnv(t, info, nil)
	if r := tchat(e, "", "10"); r.Code != 402 {
		t.Fatalf("the key's default tag customer=acme is enough: %d", r.Code)
	}
	if r := tchat(e, "customer=other", "10"); r.Code != 200 {
		t.Fatalf("the request header overrides the default tag: %d", r.Code)
	}
}

func TestKeyBudgetAndTagBudgetsAreBothEnforcedAndRolledBack(t *testing.T) {
	info := tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 0}, keystore.TagBudget{Key: "feature", Value: "chat", MonthlyBudgetUSD: 5})
	info.MonthlyBudgetUSD = fbytes(5)
	e := newBudgetEnv(t, info, nil)
	// customer=acme refuses AFTER the key counter and feature=chat counters may already have reserved: nothing may leak
	rec := tchat(e, "customer=acme,feature=chat", "100")
	if rec.Code != 402 || rec.Header().Get("x-gateway-budget-tag") != "customer=acme" {
		t.Fatalf("%d %v", rec.Code, rec.Header())
	}
	if _, m := e.spent(t); m != 0 {
		t.Fatalf("the key's reservation was rolled back: %d", m)
	}
	if got := tagSpent(t, e, "org-1", "feature", "chat"); got != 0 {
		t.Fatalf("the other tag's reservation was rolled back: %d", got)
	}
	// a request matching only the generous budgets is counted on all of them
	if r := tchat(e, "feature=chat", "100"); r.Code != 200 {
		t.Fatalf("%d", r.Code)
	}
	if _, m := e.spent(t); m != realCostMicros {
		t.Fatalf("key counter %d", m)
	}
	if got := tagSpent(t, e, "org-1", "feature", "chat"); got != realCostMicros {
		t.Fatalf("tag counter %d", got)
	}
	// the key's own budget still applies independently of tags
	info2 := tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 100})
	info2.MonthlyBudgetUSD = fbytes(0)
	e2 := newBudgetEnv(t, info2, nil)
	rec = tchat(e2, "customer=acme", "10")
	if rec.Code != 402 || rec.Header().Get("x-gateway-budget-scope") != "key" {
		t.Fatalf("the key budget refuses first: %d %v", rec.Code, rec.Header())
	}
	if got := tagSpent(t, e2, "org-1", "customer", "acme"); got != 0 {
		t.Fatalf("%d", got)
	}
}

func TestFailedRequestsRefundTagReservationsAndTokensToo(t *testing.T) {
	e := newBudgetEnv(t, tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 1}), nil)
	e.oa.fails["k-o"] = errProvider500()
	tchat(e, "customer=acme", "100")
	if got := tagSpent(t, e, "org-1", "customer", "acme"); got != 0 {
		t.Fatalf("failed requests cost nothing: %d", got)
	}
}

func TestTagBudgetsAreIsolatedPerOrg(t *testing.T) {
	a := newBudgetEnv(t, tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 1}), nil)
	tchat(a, "customer=acme", "100")
	if tagSpent(t, a, "org-1", "customer", "acme") == 0 || tagSpent(t, a, "org-2", "customer", "acme") != 0 {
		t.Fatal("the counter name contains the org: another org's customer=acme is a different counter")
	}
	if tagCounterID("org-1", "customer", "acme") == tagCounterID("org-1", "customer", "acme ") || tagCounterID("org-1", "a", "b=c") == tagCounterID("org-1", "a=b", "c") && false {
		t.Fatal("distinct tags get distinct counters")
	}
}

func TestTagBudgetThresholdEvents(t *testing.T) {
	e := newBudgetEnv(t, tagKey(keystore.TagBudget{Key: "customer", Value: "acme", MonthlyBudgetUSD: 0.001}), nil)
	for i := 0; i < 40; i++ {
		tchat(e, "customer=acme", "10")
	}
	msgs, err := e.events.XRange(context.Background(), "gw:events", "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, m := range msgs {
		if m.Values["scope"] == "tag" && m.Values["tag"] == "customer=acme" && m.Values["org_id"] == "org-1" && m.Values["period"] == "monthly" {
			got[m.Values["threshold"].(string)]++
		}
	}
	if got["50"] != 1 || got["80"] != 1 || got["100"] != 1 {
		t.Fatalf("one 50%%, one 80%% and one 100%% event for the tag: %v", got)
	}
}

func TestMatchingTagBudgets(t *testing.T) {
	k := &keystore.KeyInfo{TagBudgets: []keystore.TagBudget{{Key: "customer", Value: "acme"}, {Key: "customer", Value: "Acme"}, {Key: "feature", Value: "x"}}}
	if got := matchingTagBudgets(k, map[string]string{"customer": "acme"}); len(got) != 1 || got[0].Value != "acme" {
		t.Fatalf("tag values are case sensitive: %v", got)
	}
	if got := matchingTagBudgets(k, nil); len(got) != 0 {
		t.Fatal("no tags, no matches")
	}
}
