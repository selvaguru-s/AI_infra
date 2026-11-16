package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// module 3.3d: the "Why this model?" dry run

const (
	exOrg  = "aaaaaaaa-bbbb-cccc-dddd-000000000001"
	exProj = "aaaaaaaa-bbbb-cccc-dddd-000000000002"
	exKey  = "aaaaaaaa-bbbb-cccc-dddd-000000000003"
)

type fakeSelections struct{ key *keystore.KeyInfo }

func (f fakeSelections) KeyByID(_ context.Context, org, id string) (*keystore.KeyInfo, error) {
	if f.key == nil || org != f.key.OrgID || id != f.key.ID {
		return nil, keystore.ErrNotFound
	}
	return f.key, nil
}

func (f fakeSelections) ProjectSelection(_ context.Context, org, proj string) (keystore.Selection, error) {
	if org != exOrg || proj != exProj {
		return keystore.Selection{}, keystore.ErrNotFound
	}
	return keystore.Selection{ProjectDefault: "gpt-x"}, nil
}

func explainEnv(t *testing.T, allowed string) bEnv {
	sup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rest/v1/rpc/can_view_selection" {
			w.WriteHeader(404)
			return
		}
		w.Write([]byte(allowed))
	}))
	t.Cleanup(sup.Close)
	key := &keystore.KeyInfo{ID: exKey, OrgID: exOrg, ProjectID: exProj, AllowedModels: []string{"gpt-x"}, Selection: keystore.Selection{
		ProfileID: "a1", Profiles: []keystore.Profile{{ID: "a1", Name: "support-bot", Mode: "specific", FixedModel: "claude-x", Locked: true}}}}
	return newBudgetEnv(t, bkey(nil), func(d *Deps) {
		d.Admin = &AdminConfig{SupabaseURL: sup.URL, PublishableKey: "pub", ServiceKey: "svc"}
		d.Selections = fakeSelections{key: key}
	})
}

func explain(e bEnv, body string) (int, map[string]any) {
	rec := call(e.h, "POST", "/admin/v1/explain-model", body, map[string]string{"Authorization": "Bearer " + fakeJWT(fbUser)}, "")
	var out map[string]any
	json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestExplainUsesTheSameLogicAsLiveRequests(t *testing.T) {
	e := explainEnv(t, "true")
	// project level: "default" -> project default
	code, out := explain(e, `{"org_id":"`+exOrg+`","project_id":"`+exProj+`","model":"default"}`)
	dec, _ := out["decision"].(map[string]any)
	if code != 200 || out["error"] != nil || dec["model"] != "gpt-x" || dec["reason"] != "project default" || len(dec["steps"].([]any)) < 3 {
		t.Fatalf("project: %d %v", code, out)
	}
	// with the key: its locked agent wins, and its allowlist applies -> a clear 403 explanation, not an HTTP error
	code, out = explain(e, `{"org_id":"`+exOrg+`","project_id":"`+exProj+`","key_id":"`+exKey+`","model":"gpt-x"}`)
	errObj, _ := out["error"].(map[string]any)
	dec, _ = out["decision"].(map[string]any)
	if code != 200 || errObj["status"] != 403.0 || errObj["code"] != "model_not_allowed" || dec["agent"] != "support-bot" || !strings.Contains(errObj["message"].(string), "agent support-bot") {
		t.Fatalf("key: %d %v", code, out)
	}
	// unknown agent header explained as the same 400 the gateway would return
	_, out = explain(e, `{"org_id":"`+exOrg+`","project_id":"`+exProj+`","model":"gpt-x","agent":"nobody"}`)
	if errObj, _ := out["error"].(map[string]any); errObj["code"] != "agent_not_found" {
		t.Fatalf("agent: %v", out)
	}
}

func TestExplainRefusals(t *testing.T) {
	e := explainEnv(t, "false")
	if code, _ := explain(e, `{"org_id":"`+exOrg+`","project_id":"`+exProj+`","model":"gpt-x"}`); code != 403 {
		t.Fatal("no permission:", code)
	}
	e = explainEnv(t, "true")
	for body, want := range map[string]int{
		`{"org_id":"` + exOrg + `","project_id":"` + exProj + `","key_id":"aaaaaaaa-bbbb-cccc-dddd-00000000ffff","model":"gpt-x"}`: 404, // not this org's key
		`{"org_id":"` + exOrg + `","project_id":"aaaaaaaa-bbbb-cccc-dddd-00000000eeee","model":"gpt-x"}`:                           404, // not this org's project
		`{"org_id":"` + exOrg + `","project_id":"` + exProj + `","model":"  "}`:                                                    400,
		`{"org_id":"` + exOrg + `","project_id":"` + exProj + `","model":"gpt-x","secret":"x"}`:                                    400,
	} {
		if code, out := explain(e, body); code != want {
			t.Errorf("%s -> %d %v", body, code, out)
		}
	}
	if rec := call(e.h, "POST", "/admin/v1/explain-model", `{}`, map[string]string{"Authorization": ""}, ""); rec.Code != 401 {
		t.Fatal("no session:", rec.Code)
	}
}
