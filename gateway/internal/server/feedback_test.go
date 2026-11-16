package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/feedback"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// fakeSupa answers feedback_upsert and the feedback list like PostgREST.
type fakeSupa struct {
	mu   sync.Mutex
	got  []map[string]any
	down bool
	srv  *httptest.Server
}

func newFakeSupa(t *testing.T) *fakeSupa {
	f := &fakeSupa{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.down {
			w.WriteHeader(503)
			return
		}
		if r.Header.Get("apikey") != "svc" {
			t.Error("service key")
		}
		if strings.HasPrefix(r.URL.Path, "/rest/v1/rpc/feedback_upsert") {
			var in map[string]any
			b, _ := io.ReadAll(r.Body)
			json.Unmarshal(b, &in)
			f.got = append(f.got, in)
			json.NewEncoder(w).Encode(map[string]any{"id": "fb-1", "request_id": in["p_request"], "project_id": in["p_project"], "rating": in["p_rating"],
				"score": in["p_score"], "comment": in["p_comment"], "labels": in["p_labels"], "source": "api", "key_id": in["p_key"], "created_at": "t", "updated_at": "t"})
			return
		}
		if r.URL.Path == "/rest/v1/feedback" && r.URL.Query().Get("org_id") == "eq.org-1" {
			w.Write([]byte(`[{"id":"fb-1","request_id":"` + strings.TrimPrefix(r.URL.Query().Get("request_id"), "eq.") + `","rating":-1,"score":0,"comment":"no","labels":{},"source":"api","created_at":"t","updated_at":"t"}]`))
			return
		}
		w.Write([]byte(`[]`))
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func feedbackEnv(t *testing.T) (bEnv, *fakeSupa, *feedback.Owners) {
	sup := newFakeSupa(t)
	var owners *feedback.Owners
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		owners = &feedback.Owners{RDB: nil}
		d.Feedback = &feedback.Store{URL: sup.srv.URL, ServiceKey: "svc"}
		d.Owners = owners
	})
	owners.RDB = e.rdb
	return e, sup, owners
}

func TestFeedbackOnOwnRequest(t *testing.T) {
	e, sup, owners := feedbackEnv(t)
	// the request log sink records the owner of every successful request
	owners.Emit(reqlog.Record{RequestID: "req_0123456789abcdef01234567", OrgID: "org-1", ProjectID: "p", Status: 200})
	time.Sleep(50 * time.Millisecond)
	rec := call(e.h, "POST", "/v1/feedback", `{"request_id":"req_0123456789abcdef01234567","rating":"down","comment":" wrong tag ","labels":{"expected":"billing"}}`, nil, "")
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	var out map[string]any
	json.Unmarshal(rec.Body.Bytes(), &out)
	if out["object"] != "feedback" || out["rating"] != "down" || out["score"] != 0.0 || out["request_id"] != "req_0123456789abcdef01234567" {
		t.Fatalf("response %v", out)
	}
	g := sup.got[0]
	if g["p_org"] != "org-1" || g["p_project"] != "p" || g["p_key"] != "key-1" || g["p_rating"] != -1.0 || g["p_comment"] != "wrong tag" {
		t.Fatalf("stored with the caller's identity from the key, never from the body: %v", g)
	}
	rec = call(e.h, "GET", "/v1/feedback/req_0123456789abcdef01234567", "", nil, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"object":"list"`) || !strings.Contains(rec.Body.String(), `"rating":"down"`) {
		t.Fatal(rec.Code, rec.Body.String())
	}
}

func TestFeedbackScoreAndRatingForms(t *testing.T) {
	e, sup, owners := feedbackEnv(t)
	owners.Emit(reqlog.Record{RequestID: "req_0123456789abcdef01234567", OrgID: "org-1", ProjectID: "p", Status: 200})
	time.Sleep(50 * time.Millisecond)
	for body, want := range map[string][2]any{
		`{"request_id":"req_0123456789abcdef01234567","rating":1}`:                  {1.0, 1.0},
		`{"request_id":"req_0123456789abcdef01234567","rating":"up"}`:               {1.0, 1.0},
		`{"request_id":"req_0123456789abcdef01234567","score":0.8333}`:              {nil, 0.833},
		`{"request_id":"req_0123456789abcdef01234567","rating":"down","score":0.4}`: {-1.0, 0.4},
	} {
		sup.got = nil
		if rec := call(e.h, "POST", "/v1/feedback", body, nil, ""); rec.Code != 200 {
			t.Fatal(body, rec.Code, rec.Body.String())
		}
		if sup.got[0]["p_rating"] != want[0] || sup.got[0]["p_score"] != want[1] {
			t.Fatalf("%s -> rating %v score %v", body, sup.got[0]["p_rating"], sup.got[0]["p_score"])
		}
	}
}

func TestFeedbackRefusals(t *testing.T) {
	e, sup, owners := feedbackEnv(t)
	owners.Emit(reqlog.Record{RequestID: "req_aaaaaaaaaaaaaaaaaaaaaaaa", OrgID: "org-OTHER", ProjectID: "x", Status: 200})
	owners.Emit(reqlog.Record{RequestID: "req_0123456789abcdef01234567", OrgID: "org-1", ProjectID: "p", Status: 200})
	time.Sleep(50 * time.Millisecond)
	ok := `"request_id":"req_0123456789abcdef01234567"`
	for body, code := range map[string]int{
		`{"request_id":"req_aaaaaaaaaaaaaaaaaaaaaaaa","rating":"up"}`: 404, // another org's request: indistinguishable from unknown
		`{"request_id":"req_bbbbbbbbbbbbbbbbbbbbbbbb","rating":"up"}`: 404,
		`{"request_id":"chatcmpl-123","rating":"up"}`:                 400,
		`{` + ok + `}`:                                    400, // neither rating nor score
		`{` + ok + `,"rating":"meh"}`:                     400,
		`{` + ok + `,"rating":2}`:                         400,
		`{` + ok + `,"score":1.5}`:                        400,
		`{` + ok + `,"score":-0.1}`:                       400,
		`{` + ok + `,"rating":"up","labels":[1]}`:         400,
		`{` + ok + `,"rating":"up","org_id":"org-OTHER"}`: 400, // unknown fields are refused, so nobody can try to pick the org
		`{` + ok + `,"rating":"up","comment":"` + strings.Repeat("é", 2001) + `"}`: 400,
		`not json`: 400,
	} {
		if rec := call(e.h, "POST", "/v1/feedback", body, nil, ""); rec.Code != code {
			t.Errorf("%.80s -> %d want %d (%s)", body, rec.Code, code, rec.Body.String())
		}
	}
	if len(sup.got) != 0 {
		t.Fatal("nothing was stored")
	}
	if rec := call(e.h, "GET", "/v1/feedback/req_aaaaaaaaaaaaaaaaaaaaaaaa", "", nil, ""); rec.Code != 404 {
		t.Fatal("GET another org's request:", rec.Code)
	}
	sup.down = true
	if rec := call(e.h, "POST", "/v1/feedback", `{`+ok+`,"rating":"up"}`, nil, ""); rec.Code != 503 || !strings.Contains(rec.Body.String(), "feedback_unavailable") {
		t.Fatal("store down:", rec.Code)
	}
	e.mr.Close()
	if rec := call(e.h, "POST", "/v1/feedback", `{`+ok+`,"rating":"up"}`, nil, ""); rec.Code != 503 {
		t.Fatal("cannot check ownership: 503, never a guess:", rec.Code)
	}
}

func TestFeedbackNeedsAKeyAndIsNotLogged(t *testing.T) {
	c := &capSink{}
	sup := newFakeSupa(t)
	var owners *feedback.Owners
	e := newBudgetEnv(t, bkey(func(k *keystore.KeyInfo) {}), func(d *Deps) {
		owners = &feedback.Owners{}
		d.Feedback, d.Owners = &feedback.Store{URL: sup.srv.URL, ServiceKey: "svc"}, owners
		d.RequestLog = []reqlog.Sink{c, owners}
	})
	owners.RDB = e.rdb
	chat := call(e.h, "POST", "/v1/chat/completions", `{"model":"gpt-x","messages":[{"role":"user","content":"hi"}]}`, nil, "")
	rid := chat.Header().Get("x-request-id")
	time.Sleep(50 * time.Millisecond)
	if rec := call(e.h, "POST", "/v1/feedback", `{"request_id":"`+rid+`","rating":"up"}`, nil, ""); rec.Code != 200 {
		t.Fatal("feedback on a real request served by this gateway:", rec.Code, rec.Body.String())
	}
	if n := len(c.all()); n != 1 {
		t.Fatalf("only the chat call is in the request log: %d records", n)
	}
	if rec := call(e.h, "POST", "/v1/feedback", `{"request_id":"`+rid+`","rating":"up"}`, map[string]string{"Authorization": ""}, ""); rec.Code != 401 {
		t.Fatal("no key:", rec.Code)
	}
}

// ---- dashboard thumbs (3.2b) ----

const fbUser = "11111111-2222-3333-4444-555555555555"

func fakeJWT(sub string) string {
	enc := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
	return enc(`{"alg":"HS256"}`) + "." + enc(`{"sub":"`+sub+`","role":"authenticated"}`) + "." + enc("sig")
}

// adminSupa plays Supabase for the dashboard path: can_give_feedback (user JWT) and the service-role write RPCs.
func adminSupa(t *testing.T, allowed string) (*httptest.Server, *[]string) {
	var calls []string
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		b, _ := io.ReadAll(r.Body)
		calls = append(calls, r.URL.Path+" "+string(b))
		switch {
		case r.URL.Path == "/rest/v1/rpc/can_give_feedback":
			if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer expired") {
				w.WriteHeader(401)
				return
			}
			w.Write([]byte(allowed))
		case strings.HasPrefix(r.URL.Path, "/rest/v1/rpc/feedback_user_upsert"):
			if r.Header.Get("apikey") != "svc" {
				t.Error("writes use the service key")
			}
			var in map[string]any
			json.Unmarshal(b, &in)
			json.NewEncoder(w).Encode(map[string]any{"id": "fb-u", "request_id": in["p_request"], "rating": in["p_rating"], "score": 1, "source": "dashboard", "model": in["p_model"], "created_at": "t", "updated_at": "t"})
		case r.URL.Path == "/rest/v1/rpc/feedback_user_delete":
			w.Write([]byte("true"))
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &calls
}

func userFeedbackEnv(t *testing.T, allowed string) (bEnv, *feedback.Owners, *[]string) {
	srv, calls := adminSupa(t, allowed)
	var owners *feedback.Owners
	e := newBudgetEnv(t, bkey(nil), func(d *Deps) {
		owners = &feedback.Owners{}
		d.Feedback = &feedback.Store{URL: srv.URL, ServiceKey: "svc"}
		d.Owners = owners
		d.Admin = &AdminConfig{SupabaseURL: srv.URL, PublishableKey: "pub", ServiceKey: "svc"}
	})
	owners.RDB = e.rdb
	return e, owners, calls
}

const orgUUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

func TestDashboardThumbStoresTheUserAndModel(t *testing.T) {
	e, owners, calls := userFeedbackEnv(t, "true")
	owners.Remember(context.Background(), "req_0123456789abcdef01234567", orgUUID, "proj-1", "gpt-5-mini")
	body := `{"org_id":"` + orgUUID + `","request_id":"req_0123456789abcdef01234567","rating":"down","comment":" too slow "}`
	rec := call(e.h, "POST", "/admin/v1/feedback", body, map[string]string{"Authorization": "Bearer " + fakeJWT(fbUser)}, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"rating":"down"`) {
		t.Fatal(rec.Code, rec.Body.String())
	}
	last := (*calls)[len(*calls)-1]
	for _, want := range []string{`"p_user":"` + fbUser + `"`, `"p_project":"proj-1"`, `"p_model":"gpt-5-mini"`, `"p_rating":-1`, `"p_comment":"too slow"`, `"p_org":"` + orgUUID + `"`} {
		if !strings.Contains(last, want) {
			t.Fatalf("missing %s in %s", want, last)
		}
	}
	rec = call(e.h, "POST", "/admin/v1/feedback", `{"org_id":"`+orgUUID+`","request_id":"req_0123456789abcdef01234567","rating":"none"}`,
		map[string]string{"Authorization": "Bearer " + fakeJWT(fbUser)}, "")
	if rec.Code != 200 || !strings.HasPrefix((*calls)[len(*calls)-1], "/rest/v1/rpc/feedback_user_delete") {
		t.Fatal("take the thumb back:", rec.Code, rec.Body.String())
	}
}

func TestDashboardThumbRefusals(t *testing.T) {
	jwt := map[string]string{"Authorization": "Bearer " + fakeJWT(fbUser)}
	ok := `{"org_id":"` + orgUUID + `","request_id":"req_0123456789abcdef01234567","rating":"up"}`

	e, owners, calls := userFeedbackEnv(t, "false") // e.g. an analyst
	owners.Remember(context.Background(), "req_0123456789abcdef01234567", orgUUID, "p", "m")
	if rec := call(e.h, "POST", "/admin/v1/feedback", ok, jwt, ""); rec.Code != 403 {
		t.Fatal("role not allowed:", rec.Code)
	}
	for _, c := range *calls {
		if strings.Contains(c, "feedback_user_upsert") {
			t.Fatal("nothing written for a refused role")
		}
	}

	e, owners, _ = userFeedbackEnv(t, "true")
	owners.Remember(context.Background(), "req_0123456789abcdef01234567", "ffffffff-ffff-ffff-ffff-ffffffffffff", "p", "m") // another org's request
	if rec := call(e.h, "POST", "/admin/v1/feedback", ok, jwt, ""); rec.Code != 404 {
		t.Fatal("another org's request:", rec.Code)
	}
	if rec := call(e.h, "POST", "/admin/v1/feedback", ok, map[string]string{"Authorization": "Bearer expired.x.y"}, ""); rec.Code != 401 {
		t.Fatal("expired session:", rec.Code)
	}
	if rec := call(e.h, "POST", "/admin/v1/feedback", ok, map[string]string{"Authorization": ""}, ""); rec.Code != 401 {
		t.Fatal("no session:", rec.Code)
	}
	for _, bad := range []string{
		`{"org_id":"not-a-uuid","request_id":"req_0123456789abcdef01234567","rating":"up"}`,
		`{"org_id":"` + orgUUID + `","request_id":"req_0123456789abcdef01234567","rating":"meh"}`,
		`{"org_id":"` + orgUUID + `","request_id":"req_0123456789abcdef01234567","rating":"up","user_id":"` + fbUser + `"}`,
	} {
		if rec := call(e.h, "POST", "/admin/v1/feedback", bad, jwt, ""); rec.Code != 400 {
			t.Fatalf("%s -> %d", bad, rec.Code)
		}
	}
}
