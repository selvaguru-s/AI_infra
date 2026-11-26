package training

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

const (
	tOrg  = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	tProj = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee"
)

func TestDeleteSamplesBuildsAScopedStatement(t *testing.T) {
	var sqls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		sqls = append(sqls, string(b))
	}))
	defer srv.Close()
	a := Admin{CH: &reqlog.ClickHouse{URL: srv.URL}}
	if err := a.DeleteSamples(context.Background(), tOrg, tProj, ""); err != nil {
		t.Fatal(err)
	}
	if err := a.DeleteSamples(context.Background(), tOrg, tProj, "req_0123456789abcdef01234567"); err != nil {
		t.Fatal(err)
	}
	if len(sqls) != 2 || !strings.Contains(sqls[0], "DELETE FROM gateway.training_samples WHERE org_id = '"+tOrg+"' AND project_id = '"+tProj+"' SETTINGS") ||
		strings.Contains(sqls[0], "request_id") || !strings.Contains(sqls[1], "AND request_id = 'req_0123456789abcdef01234567'") {
		t.Fatalf("%q", sqls)
	}
}

func TestDeleteSamplesRefusesAnythingThatIsNotAnId(t *testing.T) {
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true }))
	defer srv.Close()
	a := Admin{CH: &reqlog.ClickHouse{URL: srv.URL}}
	for _, c := range [][3]string{{"x", tProj, ""}, {tOrg, "x' OR 1=1 --", ""}, {tOrg, tProj, "req_' OR '1'='1"}, {strings.ToUpper(tOrg), tProj, ""}, {"", tProj, ""}} {
		if err := a.DeleteSamples(context.Background(), c[0], c[1], c[2]); err == nil {
			t.Errorf("%v must be refused", c)
		}
	}
	if called {
		t.Fatal("ClickHouse must not be called for an invalid id")
	}
}
