package reqlog

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ClickHouse inserts batches through ClickHouse's HTTP interface (JSONEachRow): no driver dependency, works with a
// local server or ClickHouse Cloud (https). Writes are idempotent: the same batch is dropped by insert deduplication
// (deterministic token) and duplicates that slip through are collapsed by the ReplacingMergeTree table.
type ClickHouse struct {
	URL      string // e.g. http://localhost:8123 or https://xxx.clickhouse.cloud:8443
	User     string
	Password string
	Database string // default "gateway"
	HC       *http.Client
}

// dedupToken is stable for a given set of requests, so retrying a batch (worker crash, timeout) cannot double count.
func dedupToken(recs []Record) string {
	ids := make([]string, len(recs))
	for i, r := range recs {
		ids[i] = r.RequestID
	}
	sum := sha256.Sum256([]byte(strings.Join(ids, "\x00")))
	return hex.EncodeToString(sum[:16])
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// chRow is what ClickHouse receives: every column explicit, no nulls for non-Nullable columns.
func chRow(r Record) map[string]any {
	tags := r.Tags
	if tags == nil {
		tags = map[string]string{}
	}
	m := map[string]any{
		"request_id": r.RequestID, "created_at": r.CreatedAt.UTC().Format("2006-01-02 15:04:05.000"), "org_id": r.OrgID, "project_id": r.ProjectID,
		"key_id": r.KeyID, "key_prefix": r.KeyPrefix, "api": r.API, "stream": r.Stream, "model_requested": r.ModelRequested, "model": r.Model,
		"provider": r.Provider, "credential_source": r.CredentialSource, "status": r.Status, "error_code": r.ErrorCode, "outcome": r.Outcome,
		"cache": r.Cache, "prompt_tokens": r.PromptTokens, "completion_tokens": r.CompletionTokens, "cached_tokens": r.CachedTokens,
		"cache_creation_tokens": r.CacheCreationTokens, "cost_usd": fmt.Sprintf("%.8f", r.CostUSD), "saved_cost_usd": fmt.Sprintf("%.8f", r.SavedCostUSD), "saved_tokens": max(r.SavedTokens, 0),
		"latency_ms": max(r.LatencyMS, 0), "attempts": r.Attempts, "route_trail": r.RouteTrail, "tags": tags,
		"trace_id": r.TraceID, "session_id": r.SessionID, "billed_usd": fmt.Sprintf("%.8f", r.BilledUSD),
		"source": r.Source, "system_hash": r.SystemHash, "prompt_hash": r.PromptHash, "max_tokens_requested": max(r.MaxTokensRequested, 0),
		"agent": r.Agent, "selection_mode": r.SelectionMode, "selection_reason": r.SelectionReason, "rule_id": r.RuleID, "routing": r.Routing, "cascade": r.Cascade, "use_case": r.UseCase, "difficulty": min(max(r.Difficulty, 0), 5), "language": r.Language,
		"prompt_id": r.PromptID, "prompt_version": max(r.PromptVersion, 0), "filtered": r.Filtered, "filter_detail": r.FilterDetail, "guardrail_flags": r.GuardrailFlags,
		"sec_model": boolInt(r.SecModel), "end_user_id": r.EndUser,
	}
	if r.TTFTMS != nil {
		m["ttft_ms"] = max(*r.TTFTMS, 0)
	} else {
		m["ttft_ms"] = nil
	}
	return m
}

func (c *ClickHouse) Write(ctx context.Context, recs []Record) error {
	if len(recs) == 0 {
		return nil
	}
	if err := c.insert(ctx, "requests", dedupToken(recs), recs, chRow); err != nil {
		return err
	}
	if err := c.writeSpans(ctx, recs); err != nil {
		return err
	}
	var withBodies []Record
	for _, r := range recs {
		if r.RequestBody != "" || r.ResponseBody != "" {
			withBodies = append(withBodies, r)
		}
	}
	if len(withBodies) == 0 {
		return nil
	}
	// a retried batch re-sends the (idempotent) bodies insert too: same token, same rows
	return c.insert(ctx, "request_bodies", dedupToken(withBodies)+"-b", withBodies, chBodyRow)
}

func chBodyRow(r Record) map[string]any {
	return map[string]any{"request_id": r.RequestID, "created_at": r.CreatedAt.UTC().Format("2006-01-02 15:04:05.000"), "org_id": r.OrgID,
		"project_id": r.ProjectID, "request_body": r.RequestBody, "response_body": r.ResponseBody, "truncated": r.BodiesTruncated}
}

func (c *ClickHouse) insert(ctx context.Context, table, token string, recs []Record, row func(Record) map[string]any) error {
	rows := make([]map[string]any, len(recs))
	for i, r := range recs {
		rows[i] = row(r)
	}
	return c.InsertRows(ctx, table, token, rows)
}

// InsertRows inserts rows (JSONEachRow) into a table of the gateway database. The token makes a retried batch idempotent:
// ClickHouse drops a block it has already seen with the same token. Used by the training-data collector (Phase 5, F3).
func (c *ClickHouse) InsertRows(ctx context.Context, table, token string, rows []map[string]any) error {
	var body bytes.Buffer
	enc := json.NewEncoder(&body)
	for _, row := range rows {
		if err := enc.Encode(row); err != nil {
			return err
		}
	}
	db := c.Database
	if db == "" {
		db = "gateway"
	}
	q := url.Values{}
	q.Set("query", "INSERT INTO "+db+"."+table+" FORMAT JSONEachRow")
	q.Set("insert_deduplication_token", token)
	q.Set("deduplicate_blocks_in_dependent_materialized_views", "1") // a retried batch must not be counted again by the rollup views
	q.Set("date_time_input_format", "best_effort")
	q.Set("input_format_null_as_default", "1")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+q.Encode(), &body)
	if err != nil {
		return err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return &HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
	}
	return nil
}

// writeSpans stores the spans of the sampled requests of a batch (one row per span). Idempotent like the other inserts.
func (c *ClickHouse) writeSpans(ctx context.Context, recs []Record) error {
	var rows []map[string]any
	var ids []string
	for _, r := range recs {
		for _, sp := range r.Spans {
			attrs := sp.Attrs
			if attrs == nil {
				attrs = map[string]string{}
			}
			rows = append(rows, map[string]any{"trace_id": r.TraceID, "span_id": sp.SpanID, "parent_span_id": sp.ParentID, "org_id": r.OrgID, "project_id": r.ProjectID,
				"request_id": r.RequestID, "name": sp.Name, "start_time": time.UnixMicro(sp.StartUS).UTC().Format("2006-01-02 15:04:05.000000"),
				"duration_us": max(sp.DurUS, 0), "status": sp.Status, "attrs": attrs})
			ids = append(ids, r.RequestID+"/"+sp.SpanID)
		}
	}
	if len(rows) == 0 {
		return nil
	}
	var body bytes.Buffer
	enc := json.NewEncoder(&body)
	for _, row := range rows {
		if err := enc.Encode(row); err != nil {
			return err
		}
	}
	db := c.Database
	if db == "" {
		db = "gateway"
	}
	sum := sha256.Sum256([]byte(strings.Join(ids, "\x00")))
	q := url.Values{}
	q.Set("query", "INSERT INTO "+db+".spans FORMAT JSONEachRow")
	q.Set("insert_deduplication_token", hex.EncodeToString(sum[:16])+"-s")
	q.Set("date_time_input_format", "best_effort")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+q.Encode(), &body)
	if err != nil {
		return err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 20 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return &HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b))}
	}
	return nil
}

// Query runs a read-only SELECT with typed query parameters ({name:Type} in the SQL, value in params) and returns the JSONEachRow body.
// readonly=2 makes ClickHouse refuse any write even if the statement were wrong. Used by the dataset builder (Phase 5, F5).
func (c *ClickHouse) Query(ctx context.Context, sql string, params map[string]string) ([]byte, error) {
	q := url.Values{}
	q.Set("default_format", "JSONEachRow")
	q.Set("readonly", "2")
	q.Set("prefer_column_name_to_alias", "1")
	q.Set("output_format_json_quote_64bit_integers", "0")
	for k, v := range params {
		q.Set("param_"+k, v)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.URL, "/")+"/?"+q.Encode(), strings.NewReader(sql))
	if err != nil {
		return nil, err
	}
	if c.User != "" {
		req.Header.Set("X-ClickHouse-User", c.User)
		req.Header.Set("X-ClickHouse-Key", c.Password)
	}
	hc := c.HC
	if hc == nil {
		hc = &http.Client{Timeout: 2 * time.Minute}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 512<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode/100 != 2 {
		return nil, &HTTPError{Status: resp.StatusCode, Body: strings.TrimSpace(string(b[:min(len(b), 512)]))}
	}
	return b, nil
}
