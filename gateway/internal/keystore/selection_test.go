package keystore

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// a key row as PostgREST returns it with the model-selection embeds (module 3.3a)
const selectionRow = `[{"id":"k1","org_id":"o1","project_id":"p1","name":"main","environment":"live","prefix":"gw_live_ab12","profile_id":"a-bot",
 "projects":{"cache_settings":{},"routing_settings":{"default_model":"deepseek-chat","unknown_to_default":true}},
 "orgs":{"store_bodies":false,"default_model":"gpt-5-mini","tag_budgets":[],
   "model_profiles":[
     {"id":"a-bot","project_id":null,"name":"support-bot","mode":"specific","fixed_model":"claude-haiku-5-5","goal":"balanced","limits":{},"fallbacks":["gpt-5-mini"],"locked":true},
     {"id":"a-rev","project_id":"p1","name":"code-reviewer","mode":"auto","fixed_model":null,"goal":"quality","limits":{"max_output_price":15},"fallbacks":[],"locked":false},
     {"id":"a-other","project_id":"p2","name":"other-project-bot","mode":"default","fixed_model":null,"goal":"balanced","limits":{},"fallbacks":[],"locked":false}],
   "model_rules":[
     {"id":"r-org","scope":"org","scope_id":null,"pattern":"claude-*","action":"model","target":"claude-sonnet-5-5","goal":null,"priority":100,"enabled":true},
     {"id":"r-proj","scope":"project","scope_id":"p1","pattern":"gpt-4o","action":"auto","target":null,"goal":"cost","priority":10,"enabled":true},
     {"id":"r-proj2","scope":"project","scope_id":"p2","pattern":"*","action":"default","target":null,"goal":null,"priority":1,"enabled":true},
     {"id":"r-key","scope":"key","scope_id":"k1","pattern":"gpt-5","action":"model","target":"gpt-5-mini","goal":null,"priority":100,"enabled":true},
     {"id":"r-key2","scope":"key","scope_id":"k-other","pattern":"*","action":"default","target":null,"goal":null,"priority":1,"enabled":true},
     {"id":"r-agent","scope":"agent","scope_id":"a-bot","pattern":"*","action":"default","target":null,"goal":null,"priority":50,"enabled":true},
     {"id":"r-agent-other","scope":"agent","scope_id":"a-other","pattern":"*","action":"default","target":null,"goal":null,"priority":1,"enabled":true},
     {"id":"r-off","scope":"org","scope_id":null,"pattern":"*","action":"default","target":null,"goal":null,"priority":0,"enabled":false}]}}]`

func TestFetchLoadsTheKeysModelSelection(t *testing.T) {
	var gotSelect string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSelect = r.URL.Query().Get("select")
		w.Write([]byte(selectionRow))
	}))
	defer srv.Close()
	info, err := NewSupabaseSource(srv.URL, "k").Fetch(context.Background(), h)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"profile_id", "routing_settings", "default_model", "model_profiles(", "model_rules("} {
		if !strings.Contains(gotSelect, want) {
			t.Fatalf("select is missing %s: %s", want, gotSelect)
		}
	}
	s := info.Selection
	if s.OrgDefault != "gpt-5-mini" || s.ProjectDefault != "deepseek-chat" || !s.UnknownToDefault || s.ProfileID != "a-bot" {
		t.Fatalf("defaults and the key's agent: %+v", s)
	}
	if len(s.Profiles) != 2 || s.ProfileByName("support-bot") == nil || s.ProfileByName("code-reviewer") == nil || s.ProfileByName("other-project-bot") != nil {
		t.Fatalf("agents of this project and org-wide ones only: %+v", s.Profiles)
	}
	if p := s.Profile("a-bot"); p == nil || !p.Locked || p.FixedModel != "claude-haiku-5-5" || p.Fallbacks[0] != "gpt-5-mini" {
		t.Fatalf("profile fields: %+v", p)
	}
	var ids []string
	for _, r := range s.Rules {
		ids = append(ids, r.ID)
	}
	if got := strings.Join(ids, ","); got != "r-proj,r-agent,r-key,r-org" {
		t.Fatalf("only rules that can apply to this key, enabled, by priority then id: %s", got)
	}
}

func TestAKeyWithAnAgentOfAnotherProjectHasNoAgent(t *testing.T) {
	other := "a-other"
	s := buildSelection("k1", "p1", &other, nil, nil, []Profile{{ID: "a-other", ProjectID: strPtr("p2"), Name: "x"}}, nil)
	if s.ProfileID != "" || len(s.Profiles) != 0 {
		t.Fatalf("an agent bound to another project is never used: %+v", s)
	}
	if s := buildSelection("k1", "p1", nil, nil, json.RawMessage(`not json`), nil, nil); s.ProjectDefault != "" || s.UnknownToDefault {
		t.Fatal("bad routing settings are ignored, not fatal")
	}
}

func TestSelectionSurvivesTheRedisKeyCache(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(selectionRow)) }))
	defer srv.Close()
	mr := miniredis.RunT(t)
	c := NewCache(redis.NewClient(&redis.Options{Addr: mr.Addr()}), NewSupabaseSource(srv.URL, "k"), time.Minute, time.Minute, time.Hour)
	if _, err := c.Lookup(context.Background(), h); err != nil {
		t.Fatal(err)
	}
	srv.Close() // second lookup must come from Redis / memory with the selection intact
	info, err := c.Lookup(context.Background(), h)
	if err != nil || info.Selection.ProfileID != "a-bot" || len(info.Selection.Rules) != 4 {
		t.Fatalf("cached selection: %+v %v", info.Selection, err)
	}
}

func strPtr(s string) *string { return &s }
