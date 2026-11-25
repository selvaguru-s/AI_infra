package billing

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

// B1: Supabase.Apply recognises a deleted organization (Postgres 23503, HTTP 409) and nothing else.
func TestSupabaseApplyMapsAForeignKeyViolationToOrgGone(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		gone   bool
	}{
		{"deleted org", 409, `{"code":"23503","details":"Key (org_id)=(x) is not present in table \"orgs\".","message":"insert or update on table \"org_balances\" violates foreign key constraint"}`, true},
		{"another 409", 409, `{"code":"23505","message":"duplicate key"}`, false},
		{"server error", 500, `{"code":"23503"}`, false},
		{"not json", 409, `conflict`, false},
	}
	for _, c := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(c.status); w.Write([]byte(c.body)) }))
		s := &Supabase{URL: srv.URL, ServiceKey: "k"}
		_, _, err := s.Apply(context.Background(), "org", "usage", -1, "i", "r", nil)
		srv.Close()
		if err == nil || errors.Is(err, ErrOrgGone) != c.gone {
			t.Errorf("%s: want gone=%v, got err=%v", c.name, c.gone, err)
		}
	}
}
