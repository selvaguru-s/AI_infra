package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

const (
	refreshKeyID = "5b0c1f7e-2a43-4c8e-9d1a-0f6e2b7c9a11"
	refreshHash  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
)

// expiringStore is a key store that records which hashes were expired.
type expiringStore struct {
	mu      sync.Mutex
	expired []string
	err     error
}

func (s *expiringStore) Lookup(ctx context.Context, hash string) (*keystore.KeyInfo, error) {
	return nil, keystore.ErrNotFound
}
func (s *expiringStore) Expire(ctx context.Context, hash string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	s.expired = append(s.expired, hash)
	return nil
}

// fakeREST answers the two PostgREST reads: as the user (RLS: visible or not) and with the service key (the hash).
type fakeREST struct {
	mu        sync.Mutex
	userSees  bool
	userCode  int
	reqs      []string // "user|service path"
	hashValue string
}

func (f *fakeREST) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		who := "service"
		if r.Header.Get("Authorization") != "" {
			who = "user"
		}
		f.reqs = append(f.reqs, who+" "+r.URL.RequestURI())
		w.Header().Set("Content-Type", "application/json")
		if who == "user" {
			if r.Header.Get("apikey") != "sb_publishable_x" || r.Header.Get("Authorization") != "Bearer "+userJWT {
				w.WriteHeader(500)
				return
			}
			if f.userCode != 0 && f.userCode != 200 {
				w.WriteHeader(f.userCode)
				_, _ = io.WriteString(w, `{"message":"JWT expired"}`)
				return
			}
			if f.userSees {
				_, _ = io.WriteString(w, `[{"id":"`+refreshKeyID+`"}]`)
			} else {
				_, _ = io.WriteString(w, `[]`)
			}
			return
		}
		if r.Header.Get("apikey") != "sb_secret_svc" {
			w.WriteHeader(500)
			return
		}
		_, _ = io.WriteString(w, `[{"secret_hash":"`+f.hashValue+`"}]`)
	})
}

func refreshEnv(t *testing.T, store keystore.Store) (http.Handler, *fakeREST) {
	t.Helper()
	fr := &fakeREST{userSees: true, hashValue: refreshHash}
	srv := httptest.NewServer(fr.handler())
	t.Cleanup(srv.Close)
	cfg := &AdminConfig{SupabaseURL: srv.URL, PublishableKey: "sb_publishable_x", ServiceKey: "sb_secret_svc"}
	return New(Deps{Keys: store, Admin: cfg, Log: slog.New(slog.NewJSONHandler(io.Discard, nil))}), fr
}

func refreshPost(h http.Handler, body, jwt string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/admin/v1/keys/refresh", strings.NewReader(body))
	if jwt != "" {
		req.Header.Set("Authorization", "Bearer "+jwt)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestKeyRefreshExpiresTheKeyAfterCheckingTheUser(t *testing.T) {
	st := &expiringStore{}
	h, fr := refreshEnv(t, st)
	rec := refreshPost(h, `{"key_id":"`+strings.ToUpper(refreshKeyID)+`"}`, userJWT)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"refreshed":true`) {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	if len(st.expired) != 1 || st.expired[0] != refreshHash {
		t.Fatalf("expired %v", st.expired)
	}
	if len(fr.reqs) != 2 || !strings.HasPrefix(fr.reqs[0], "user /rest/v1/api_keys?select=id&id=eq."+refreshKeyID) || !strings.HasPrefix(fr.reqs[1], "service /rest/v1/api_keys?select=secret_hash") {
		t.Fatalf("the user check must come first, then the service read: %v", fr.reqs)
	}
	if strings.Contains(rec.Body.String(), refreshHash) {
		t.Fatal("the hash must never be returned")
	}
}

func TestKeyRefreshRefusesAKeyTheUserCannotSee(t *testing.T) {
	st := &expiringStore{}
	h, fr := refreshEnv(t, st)
	fr.userSees = false
	rec := refreshPost(h, `{"key_id":"`+refreshKeyID+`"}`, userJWT)
	if rec.Code != 404 || len(st.expired) != 0 || len(fr.reqs) != 1 {
		t.Fatalf("a key of another org (or a role that cannot see keys) must be refused before any service read: %d %v %v", rec.Code, st.expired, fr.reqs)
	}
}

func TestKeyRefreshRequestValidation(t *testing.T) {
	st := &expiringStore{}
	h, fr := refreshEnv(t, st)
	for _, c := range []struct {
		body, jwt string
		code      int
	}{
		{`{"key_id":"` + refreshKeyID + `"}`, "", 401},
		{`{"key_id":"` + refreshKeyID + `"}`, "not-a-jwt", 401},
		{`{"key_id":"nope"}`, userJWT, 400},
		{`{"key_id":"` + refreshKeyID + `","x":1}`, userJWT, 400},
		{`not json`, userJWT, 400},
	} {
		if rec := refreshPost(h, c.body, c.jwt); rec.Code != c.code {
			t.Errorf("%q jwt=%q: got %d want %d", c.body, c.jwt, rec.Code, c.code)
		}
	}
	if len(st.expired) != 0 || len(fr.reqs) != 0 {
		t.Fatalf("bad requests must not reach Supabase or the cache: %v %v", fr.reqs, st.expired)
	}
	fr.userCode = 401
	if rec := refreshPost(h, `{"key_id":"`+refreshKeyID+`"}`, userJWT); rec.Code != 401 {
		t.Fatalf("an expired session: %d", rec.Code)
	}
}

func TestKeyRefreshRejectsABadHashAndCacheErrors(t *testing.T) {
	st := &expiringStore{}
	h, fr := refreshEnv(t, st)
	fr.hashValue = "../../etc"
	if rec := refreshPost(h, `{"key_id":"`+refreshKeyID+`"}`, userJWT); rec.Code != 502 || len(st.expired) != 0 {
		t.Fatalf("an unexpected hash must not reach the cache: %d %v", rec.Code, st.expired)
	}
	fr.hashValue = refreshHash
	st.err = errors.New("redis down")
	if rec := refreshPost(h, `{"key_id":"`+refreshKeyID+`"}`, userJWT); rec.Code != 502 || !strings.Contains(rec.Body.String(), "within a minute") {
		t.Fatalf("a cache error is reported honestly: %d %s", rec.Code, rec.Body)
	}
}

func TestKeyRefreshWithoutAnExpiringCache(t *testing.T) {
	h, fr := refreshEnv(t, &fakeStore{})
	rec := refreshPost(h, `{"key_id":"`+refreshKeyID+`"}`, userJWT)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"refreshed":false`) || len(fr.reqs) != 1 {
		t.Fatalf("got %d %s %v", rec.Code, rec.Body, fr.reqs)
	}
}

func TestKeyRefreshIsRateLimitedPerKey(t *testing.T) {
	st := &expiringStore{}
	h, _ := refreshEnv(t, st)
	var last int
	for i := 0; i < 31; i++ {
		last = refreshPost(h, `{"key_id":"`+refreshKeyID+`"}`, userJWT).Code
	}
	if last != 429 || len(st.expired) != 30 {
		t.Fatalf("31st refresh within a minute: %d, expired %d", last, len(st.expired))
	}
}
