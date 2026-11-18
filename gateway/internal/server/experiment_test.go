package server

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// module 3.14b: canary splits on rules and opt-in exploration of the auto router's runner-up

func splitKey(pct int) keystore.KeyInfo {
	return selKey(func(s *keystore.Selection) {
		s.Rules = []keystore.Rule{{ID: "cafe0001-aaaa", Scope: "org", Pattern: "gpt-x", Action: "model", Target: "claude-x", Enabled: true, SplitPct: pct}}
	})
}

func TestCanarySplitSendsAboutTheConfiguredShare(t *testing.T) {
	for _, pct := range []int{10, 50, 100} {
		c := &capSink{}
		e := logEnv(t, splitKey(pct), c)
		const n = 1000
		in := 0
		for i := 0; i < n; i++ {
			rec := call(e.h, "POST", "/v1/chat/completions", fmt.Sprintf(`{"model":"gpt-x","messages":[{"role":"user","content":"q%d"}]}`, i), nil, "")
			if rec.Code != 200 {
				t.Fatalf("%d", rec.Code)
			}
			switch rec.Header().Get("x-model-used") {
			case "claude-x":
				in++
				if pct < 100 && !strings.Contains(rec.Header().Get("x-selection-reason"), "canary") {
					t.Fatalf("a split request says so: %v", rec.Header())
				}
			case "gpt-x":
			default:
				t.Fatalf("unexpected model %v", rec.Header())
			}
		}
		// binomial: sigma = sqrt(n p (1-p)); allow 4 sigma
		want := float64(n*pct) / 100
		sigma := 0.0
		if pct < 100 {
			sigma = 15.8 // sqrt(1000 * .5 * .5) is the largest of the three
		}
		if float64(in) < want-4*sigma || float64(in) > want+4*sigma || (pct == 100 && in != n) {
			t.Fatalf("split %d%%: %d of %d requests used the rule", pct, in, n)
		}
		tagged := 0
		for _, r := range c.all() {
			if r.Tags["experiment"] == "canary" {
				tagged++
				if r.Tags["canary_rule"] != "cafe0001" || r.Model != "claude-x" {
					t.Fatalf("tags %v model %s", r.Tags, r.Model)
				}
			}
		}
		if pct == 100 && tagged != 0 {
			t.Fatalf("a normal rule (100%%) is not a canary: %d tagged", tagged)
		}
		if pct < 100 && tagged != in {
			t.Fatalf("every canary request is tagged and no other: tagged %d, used %d", tagged, in)
		}
	}
}

func TestCanaryFallsThroughToTheNextRule(t *testing.T) {
	// the canary (priority 1) does not catch this request, so the catch-all behind it does
	e := newBudgetEnv(t, selKey(func(s *keystore.Selection) {
		s.Rules = []keystore.Rule{
			{ID: "cafe0001-aaaa", Scope: "org", Pattern: "gpt-x", Action: "model", Target: "claude-x", Enabled: true, SplitPct: 1, Priority: 1},
			{ID: "beef0002-bbbb", Scope: "org", Pattern: "gpt-*", Action: "model", Target: "gpt-x", Enabled: true, Priority: 2},
		}
	}), nil)
	var other, canary int
	for i := 0; i < 300; i++ {
		rec := call(e.h, "POST", "/v1/chat/completions", fmt.Sprintf(`{"model":"gpt-x","messages":[{"role":"user","content":"q%d"}]}`, i), nil, "")
		if strings.Contains(rec.Header().Get("x-selection-reason"), "beef0002") {
			other++
		} else if strings.Contains(rec.Header().Get("x-selection-reason"), "canary 1%") {
			canary++
		} else {
			t.Fatalf("%v", rec.Header())
		}
	}
	if other < 280 || canary > 20 {
		t.Fatalf("1%% canary over 300 requests: canary %d, next rule %d", canary, other)
	}
}

func exploreAgent(pct string) keystore.KeyInfo {
	return selKey(func(s *keystore.Selection) {
		s.ProfileID = "a-auto"
		s.Profiles = append(s.Profiles, keystore.Profile{ID: "a-auto", Name: "autobot", Mode: "auto", Goal: "quality", Limits: json.RawMessage(`{` + pct + `}`)})
	})
}

func TestExplorationSendsTheRunnerUpAboutTheConfiguredShare(t *testing.T) {
	e := newAutoEnv(t, exploreAgent(`"explore_pct": 2`), nil)
	const n = 1000
	explored := 0
	for i := 0; i < n; i++ {
		rec := autoCall(e, fmt.Sprintf(`{"model":"auto","messages":[{"role":"user","content":"What is the capital of France? %d"}]}`, i), map[string]string{"X-Gateway-Session-Id": "one-session"})
		if rec.Code != 200 {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		if strings.Contains(rec.Header().Get("x-selection-reason"), "exploration") {
			explored++
		}
	}
	// 2% of 1000 = 20, sigma 4.4: allow 4 sigma
	if explored < 3 || explored > 38 {
		t.Fatalf("exploration at 2%%: %d of %d", explored, n)
	}
	tagged := 0
	for _, r := range e.log.all() {
		var rr struct {
			Chosen   string `json:"chosen"`
			Explored bool   `json:"explored"`
			Ranked   []struct {
				Model string `json:"model"`
			} `json:"ranked"`
		}
		if err := json.Unmarshal([]byte(r.Routing), &rr); err != nil {
			t.Fatal(err)
		}
		if r.Tags["experiment"] == "explore" {
			tagged++
			if !rr.Explored || len(rr.Ranked) < 2 || rr.Chosen != rr.Ranked[1].Model || r.Model != rr.Chosen {
				t.Fatalf("an explored request used the runner-up: %+v model %s", rr, r.Model)
			}
		} else if rr.Explored || (len(rr.Ranked) > 0 && rr.Chosen != rr.Ranked[0].Model && !strings.Contains(r.SelectionReason, "same session")) {
			t.Fatalf("a normal request used the top candidate: %+v", rr)
		}
	}
	if tagged != explored {
		t.Fatalf("every explored request is tagged: %d vs %d", tagged, explored)
	}
	// exploration never moves the session: it still holds the model the router would pick
	e.sessions.mu.Lock()
	defer e.sessions.mu.Unlock()
	for k, v := range e.sessions.m {
		if v != "big" {
			t.Fatalf("session %s moved to %s", k, v)
		}
	}
}

func TestExplorationIsOptInAndCapped(t *testing.T) {
	e := newAutoEnv(t, exploreAgent(`"max_output_price": 100`), nil) // no explore_pct: off
	for i := 0; i < 300; i++ {
		rec := autoCall(e, fmt.Sprintf(`{"model":"auto","messages":[{"role":"user","content":"q %d"}]}`, i), nil)
		if strings.Contains(rec.Header().Get("x-selection-reason"), "exploration") {
			t.Fatal("exploration is off unless the agent asks for it")
		}
	}
	// 500% is capped to 10%: far from every request
	e2 := newAutoEnv(t, exploreAgent(`"explore_pct": 500`), nil)
	explored := 0
	for i := 0; i < 500; i++ {
		rec := autoCall(e2, fmt.Sprintf(`{"model":"auto","messages":[{"role":"user","content":"q %d"}]}`, i), nil)
		if strings.Contains(rec.Header().Get("x-selection-reason"), "exploration") {
			explored++
		}
	}
	if explored < 20 || explored > 90 {
		t.Fatalf("the share is capped at 10%%: %d of 500", explored)
	}
}
