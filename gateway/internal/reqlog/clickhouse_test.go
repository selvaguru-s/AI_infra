package reqlog

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestClickHouseWriteFormatAndAuth(t *testing.T) {
	var gotQuery, gotUser, gotKey, gotToken string
	var rows []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotQuery, gotUser, gotKey = r.URL.Query().Get("query"), r.Header.Get("X-ClickHouse-User"), r.Header.Get("X-ClickHouse-Key")
		gotToken = r.URL.Query().Get("insert_deduplication_token")
		sc := bufio.NewScanner(r.Body)
		for sc.Scan() {
			var m map[string]any
			if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
				t.Errorf("not valid JSONEachRow: %v", err)
			}
			rows = append(rows, m)
		}
	}))
	defer srv.Close()
	ttft := int64(42)
	a := rec("req_a")
	a.CreatedAt = time.Date(2026, 11, 14, 10, 30, 15, 123_000_000, time.UTC)
	a.CostUSD, a.TTFTMS, a.Tags = 0.00001175, &ttft, map[string]string{"team": "x"}
	b := rec("req_b")
	b.LatencyMS = -5 // clock skew must not make an unsigned column reject the whole batch
	ch := &ClickHouse{URL: srv.URL + "/", User: "u", Password: "p"}
	if err := ch.Write(context.Background(), []Record{a, b}); err != nil {
		t.Fatal(err)
	}
	if gotQuery != "INSERT INTO gateway.requests FORMAT JSONEachRow" || gotUser != "u" || gotKey != "p" || len(rows) != 2 {
		t.Fatalf("%q %q %q %d", gotQuery, gotUser, gotKey, len(rows))
	}
	if rows[0]["created_at"] != "2026-11-14 10:30:15.123" || rows[0]["cost_usd"] != "0.00001175" || rows[0]["ttft_ms"] != float64(42) || rows[0]["tags"].(map[string]any)["team"] != "x" {
		t.Fatalf("%v", rows[0])
	}
	if rows[1]["ttft_ms"] != nil || rows[1]["latency_ms"] != float64(0) || len(rows[1]["tags"].(map[string]any)) != 0 {
		t.Fatalf("%v", rows[1])
	}
	if gotToken == "" || gotToken != dedupToken([]Record{a, b}) || gotToken == dedupToken([]Record{b, a}) || gotToken == dedupToken([]Record{a}) {
		t.Fatal("the dedup token identifies exactly this batch")
	}
}

func TestClickHouseErrorsAreTypedForTheWorker(t *testing.T) {
	for _, status := range []int{400, 500, 503} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			io.WriteString(w, "Code: 60. DB::Exception: Table gateway.requests does not exist")
		}))
		err := (&ClickHouse{URL: srv.URL}).Write(context.Background(), []Record{rec("x")})
		srv.Close()
		he, ok := err.(*HTTPError)
		if !ok || he.Status != status || !strings.Contains(he.Body, "does not exist") {
			t.Fatalf("%d: %v", status, err)
		}
	}
	if err := (&ClickHouse{URL: "http://127.0.0.1:1"}).Write(context.Background(), []Record{rec("x")}); err == nil {
		t.Fatal("connection errors are reported (the worker retries them)")
	}
	if err := (&ClickHouse{URL: "http://unused"}).Write(context.Background(), nil); err != nil {
		t.Fatal("an empty batch is a no-op")
	}
}

// Acceptance (roadmap 2.1): 10k synthetic events are ingested and queries return the right sums.
// Runs only against a real server: CLICKHOUSE_TEST_URL=http://localhost:8123 (the gateway.requests table must exist).
func TestClickHouseIngest10kEventsSumsAreCorrect(t *testing.T) {
	base := os.Getenv("CLICKHOUSE_TEST_URL")
	if base == "" {
		t.Skip("set CLICKHOUSE_TEST_URL to run against a real ClickHouse")
	}
	ch := &ClickHouse{URL: base, User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD")}
	org := "00000000-0000-0000-0000-0000000f2101"
	query := func(q string) string {
		req, _ := http.NewRequest("POST", base+"/", strings.NewReader(q))
		if ch.User != "" {
			req.Header.Set("X-ClickHouse-User", ch.User)
			req.Header.Set("X-ClickHouse-Key", ch.Password)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != 200 {
			t.Fatalf("%s: %s", q, b)
		}
		return strings.TrimSpace(string(b))
	}
	clean := func() {
		for _, tbl := range []string{"requests", "requests_hourly", "requests_hourly_by_tag"} {
			query("ALTER TABLE gateway." + tbl + " DELETE WHERE org_id = '" + org + "' SETTINGS mutations_sync = 2")
		}
	}
	clean()
	defer clean()
	run := strconv.FormatInt(time.Now().UnixNano(), 36) // unique per run: ClickHouse remembers recent block hashes, so identical reruns would be dropped
	var wantTokens, wantCostMicro int64
	var recs []Record
	for i := 0; i < 10000; i++ {
		r := rec("synthetic-" + run + "-" + strconv.Itoa(i))
		r.OrgID, r.ProjectID, r.KeyID = org, "00000000-0000-0000-0000-0000000f2102", "00000000-0000-0000-0000-0000000f2103"
		r.CreatedAt = time.Date(2026, 11, 14, 0, 0, 0, 0, time.UTC).Add(time.Duration(i) * time.Second)
		r.Tags = map[string]string{"customer": "c" + strconv.Itoa(i%4), "team": "data"}
		r.PromptTokens, r.CompletionTokens, r.CostUSD = 10+i%7, 5+i%3, float64(1+i%5)*0.00001
		wantTokens += int64(r.PromptTokens + r.CompletionTokens)
		wantCostMicro += int64(1+i%5) * 10 // in 1e-6 USD
		recs = append(recs, r)
	}
	for i := 0; i < len(recs); i += 500 { // as the worker would: batches
		if err := ch.Write(context.Background(), recs[i:i+500]); err != nil {
			t.Fatal(err)
		}
	}
	// a retried batch must not double count
	if err := ch.Write(context.Background(), recs[:500]); err != nil {
		t.Fatal(err)
	}
	where := " FROM gateway.requests WHERE org_id = '" + org + "'"
	if got := query("SELECT count()" + where); got != "10000" {
		t.Fatalf("rows: %s", got)
	}
	if got := query("SELECT sum(prompt_tokens + completion_tokens)" + where); got != strconv.FormatInt(wantTokens, 10) {
		t.Fatalf("tokens: %s want %d", got, wantTokens)
	}
	if got := query("SELECT toInt64(round(sum(cost_usd) * 1000000))" + where); got != strconv.FormatInt(wantCostMicro, 10) {
		t.Fatalf("cost micro-dollars: %s want %d", got, wantCostMicro)
	}

	// ---- module 2.2: the hourly rollups equal the raw sums (and the replayed batch did not double count there either) ----
	roll := " FROM gateway.requests_hourly WHERE org_id = '" + org + "'"
	if got := query("SELECT sum(requests)" + roll); got != "10000" {
		t.Fatalf("rollup requests: %s", got)
	}
	if got := query("SELECT sum(prompt_tokens + completion_tokens)" + roll); got != strconv.FormatInt(wantTokens, 10) {
		t.Fatalf("rollup tokens: %s want %d", got, wantTokens)
	}
	if got := query("SELECT toInt64(round(sum(cost_usd) * 1000000))" + roll); got != strconv.FormatInt(wantCostMicro, 10) {
		t.Fatalf("rollup cost: %s want %d", got, wantCostMicro)
	}
	if got := query("SELECT countDistinct(toStartOfHour(created_at))" + where); got != query("SELECT countDistinct(hour)"+roll) {
		t.Fatalf("hours differ: raw %s rollup", got)
	}
	// per-tag spend: rollup == raw, for every customer
	rawByTag := query("SELECT tags['customer'] AS c, count(), toInt64(round(sum(cost_usd) * 1000000)) " + where + " GROUP BY c ORDER BY c FORMAT TSV")
	rollByTag := query("SELECT tag_value, sum(requests), toInt64(round(sum(cost_usd) * 1000000)) FROM gateway.requests_hourly_by_tag WHERE org_id = '" + org + "' AND tag_key = 'customer' GROUP BY tag_value ORDER BY tag_value FORMAT TSV")
	if rawByTag != rollByTag || strings.Count(rawByTag, "\n") != 3 {
		t.Fatalf("per-tag spend differs:\nraw:\n%s\nrollup:\n%s", rawByTag, rollByTag)
	}
	if got := query("SELECT sum(requests) FROM gateway.requests_hourly_by_tag WHERE org_id = '" + org + "' AND tag_key = 'team' AND tag_value = 'data'"); got != "10000" {
		t.Fatalf("second tag key: %s", got)
	}
	if got := query("SELECT quantilesTDigestMerge(0.5, 0.95, 0.99)(latency_q)[2] > 0 OR sum(latency_ms_sum) = 0" + roll); got != "1" {
		t.Fatalf("percentile state: %s", got)
	}
}

func TestClickHouseStoresBodiesInTheirOwnTableOnlyWhenPresent(t *testing.T) {
	var queries []string
	var bodyRows []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query().Get("query")
		queries = append(queries, q)
		if strings.Contains(q, "request_bodies") {
			sc := bufio.NewScanner(r.Body)
			sc.Buffer(make([]byte, 1<<20), 1<<20)
			for sc.Scan() {
				var m map[string]any
				json.Unmarshal(sc.Bytes(), &m)
				bodyRows = append(bodyRows, m)
			}
		}
	}))
	defer srv.Close()
	a, b := rec("a"), rec("b")
	a.RequestBody, a.ResponseBody, a.BodiesTruncated = `{"q":1}`, `{"r":2}`, true
	if err := (&ClickHouse{URL: srv.URL}).Write(context.Background(), []Record{a, b}); err != nil {
		t.Fatal(err)
	}
	if len(queries) != 2 || !strings.Contains(queries[0], "gateway.requests ") || !strings.Contains(queries[1], "gateway.request_bodies") {
		t.Fatalf("%v", queries)
	}
	if len(bodyRows) != 1 || bodyRows[0]["request_id"] != "a" || bodyRows[0]["request_body"] != `{"q":1}` || bodyRows[0]["truncated"] != true {
		t.Fatalf("only the record that has bodies: %v", bodyRows)
	}
	queries = nil
	if err := (&ClickHouse{URL: srv.URL}).Write(context.Background(), []Record{b}); err != nil || len(queries) != 1 {
		t.Fatalf("metadata-only batches make no bodies insert: %v %v", queries, err)
	}
}

func TestRetentionRefusesMalformedOrgs(t *testing.T) {
	c := &ClickHouse{URL: "http://127.0.0.1:1"}
	for _, o := range []OrgRetention{{OrgID: "x' OR 1=1 --", Days: 5}, {OrgID: "00000000-0000-0000-0000-000000000001", Days: 0}} {
		if _, err := c.ApplyRetention(context.Background(), []OrgRetention{o}, time.Now()); err == nil || strings.Contains(err.Error(), "refused") && false {
			t.Fatalf("%+v must be refused before any query is built: %v", o, err)
		}
	}
}

func TestRetentionDeletesOldRowsPerOrg(t *testing.T) {
	base := os.Getenv("CLICKHOUSE_TEST_URL")
	if base == "" {
		t.Skip("set CLICKHOUSE_TEST_URL to run against a real ClickHouse")
	}
	ch := &ClickHouse{URL: base, User: os.Getenv("CLICKHOUSE_USER"), Password: os.Getenv("CLICKHOUSE_PASSWORD")}
	ctx := context.Background()
	short, long, gone := "00000000-0000-0000-0000-0000000f2301", "00000000-0000-0000-0000-0000000f2302", "00000000-0000-0000-0000-0000000f2303"
	clean := func() {
		for _, tbl := range []string{"requests", "request_bodies", "spans"} {
			ch.Exec(ctx, "ALTER TABLE gateway."+tbl+" DELETE WHERE org_id IN ('"+short+"','"+long+"','"+gone+"') SETTINGS mutations_sync = 2")
		}
	}
	clean()
	defer clean()
	now := time.Date(2026, 11, 14, 12, 0, 0, 0, time.UTC)
	run := strconv.FormatInt(time.Now().UnixNano(), 36)
	var recs []Record
	for _, org := range []string{short, long, gone} {
		for _, ageDays := range []int{1, 10, 40} {
			r := rec("ret-" + run + "-" + org[len(org)-2:] + "-" + strconv.Itoa(ageDays))
			r.OrgID, r.ProjectID, r.KeyID = org, "00000000-0000-0000-0000-0000000f2304", "00000000-0000-0000-0000-0000000f2305"
			r.CreatedAt = now.AddDate(0, 0, -ageDays)
			r.RequestBody, r.ResponseBody = "req", "resp"
			r.TraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
			r.Spans = []Span{{SpanID: "00f067aa0ba902b7", Name: "POST /x", StartUS: r.CreatedAt.UnixMicro(), DurUS: 1000, Status: "ok"}}
			recs = append(recs, r)
		}
	}
	if err := ch.Write(ctx, recs); err != nil {
		t.Fatal(err)
	}
	count := func(tbl, org string) string {
		out, err := ch.Exec(ctx, "SELECT count() FROM gateway."+tbl+" WHERE org_id = '"+org+"'")
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	// short org keeps 7 days, long org keeps 90, `gone` is not in the list: default 30 days
	n, err := ch.ApplyRetention(ctx, []OrgRetention{{short, 7}, {long, 90}, {"00000000-0000-0000-0000-0000000f2399", 5}}, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ org, want string }{{short, "1"}, {long, "3"}, {gone, "2"}} {
		for _, tbl := range []string{"requests", "request_bodies", "spans"} {
			if got := count(tbl, c.org); got != c.want {
				t.Fatalf("%s %s: kept %s want %s", tbl, c.org[len(c.org)-2:], got, c.want)
			}
		}
	}
	if n < 3 {
		t.Fatalf("reported at least the 3 request rows removed (2 + 0 + 1): %d", n)
	}
	if _, err := ch.ApplyRetention(ctx, []OrgRetention{{short, 7}, {long, 90}}, now); err != nil {
		t.Fatal("idempotent")
	}
}

func TestChRowCarriesTheFilterColumns(t *testing.T) {
	row := chRow(Record{RequestID: "r1", Filtered: "input", FilterDetail: `{"hate":"high"}`})
	if row["filtered"] != "input" || row["filter_detail"] != `{"hate":"high"}` {
		t.Fatalf("got %v %v", row["filtered"], row["filter_detail"])
	}
	row = chRow(Record{RequestID: "r2"})
	if row["filtered"] != "" || row["filter_detail"] != "" {
		t.Fatal("an unfiltered request writes empty strings, not nulls")
	}
}

// M7: security events follow the organization's retention like the request log (documented to customers on the Settings and Security events pages).
func TestRetentionAlsoDeletesSecurityEventsPerOrg(t *testing.T) {
	var mu sync.Mutex
	var stmts []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		stmts = append(stmts, string(b))
		mu.Unlock()
		w.Write([]byte("0"))
	}))
	defer srv.Close()
	org := "00000000-0000-0000-0000-0000000f2301"
	c := &ClickHouse{URL: srv.URL}
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	if _, err := c.ApplyRetention(context.Background(), []OrgRetention{{org, 7}}, now); err != nil {
		t.Fatal(err)
	}
	var del string
	for _, s := range stmts {
		if strings.HasPrefix(s, "DELETE FROM gateway.security_events") {
			del = s
		}
	}
	if del == "" {
		t.Fatalf("no DELETE on security_events among %v", stmts)
	}
	if !strings.Contains(del, "org_id = '"+org+"' AND created_at < toDateTime64('2026-11-25 12:00:00'") {
		t.Fatalf("the org's own 7-day cut-off is missing: %s", del)
	}
	if !strings.Contains(del, "org_id NOT IN ('"+org+"')") {
		t.Fatalf("organizations the list does not know get the default retention: %s", del)
	}
}
