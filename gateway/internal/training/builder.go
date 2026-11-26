package training

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// BuildRow is one row of dataset_builds as the worker sees it.
type BuildRow struct {
	ID        string          `json:"id"`
	OrgID     string          `json:"org_id"`
	ProjectID string          `json:"project_id"`
	Name      string          `json:"name"`
	Params    json.RawMessage `json:"params"`
	Status    string          `json:"status"`
}

// Builder turns collected samples into a training dataset (Phase 5, F5). It reads ClickHouse (read-only) and Postgres through PostgREST with
// the service key, and writes the new dataset version, its items and the report.
type Builder struct {
	CH          *reqlog.ClickHouse
	SupabaseURL string
	ServiceKey  string
	HC          *http.Client
	Now         func() time.Time
	MaxRead     int // newest samples looked at (default 30,000)
	Log         *slog.Logger
}

const itemBatch = 500

func (b *Builder) now() time.Time {
	if b.Now != nil {
		return b.Now()
	}
	return time.Now()
}

func (b *Builder) client() *http.Client {
	if b.HC != nil {
		return b.HC
	}
	return &http.Client{Timeout: 60 * time.Second}
}

func (b *Builder) logger() *slog.Logger {
	if b.Log != nil {
		return b.Log
	}
	return slog.Default()
}

// sb calls PostgREST with the service key.
func (b *Builder) sb(ctx context.Context, method, path string, body any, prefer string, extra map[string]string) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(b.SupabaseURL, "/")+"/rest/v1/"+path, rd)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("apikey", b.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+b.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	for k, v := range extra {
		req.Header.Set(k, v)
	}
	resp, err := b.client().Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	return resp.StatusCode, out, nil
}

func sbErr(op string, status int, body []byte) error {
	return fmt.Errorf("%s: database answered %d: %.200s", op, status, body)
}

// Claim takes the oldest queued build (or a crashed one) or returns nil when there is nothing to do.
func (b *Builder) Claim(ctx context.Context, worker string) (*BuildRow, error) {
	st, body, err := b.sb(ctx, http.MethodPost, "rpc/dataset_build_claim", map[string]any{"p_worker": worker}, "", nil)
	if err != nil {
		return nil, err
	}
	if st != http.StatusOK {
		return nil, sbErr("claim", st, body)
	}
	var rows []BuildRow
	if err := json.Unmarshal(body, &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 || rows[0].ID == "" {
		return nil, nil
	}
	return &rows[0], nil
}

// Heartbeat says the worker is alive (a build whose heartbeat stops is taken over by another worker).
func (b *Builder) Heartbeat(ctx context.Context, id string) {
	_, _, _ = b.sb(ctx, http.MethodPatch, "dataset_builds?id=eq."+url.QueryEscape(id), map[string]any{"heartbeat_at": b.now().UTC().Format(time.RFC3339)}, "return=minimal", nil)
}

// Run does one build from start to finish and records the outcome on the build row. It never panics out and never leaves a half dataset.
func (b *Builder) Run(ctx context.Context, row BuildRow) {
	hbCtx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		t := time.NewTicker(20 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-t.C:
				b.Heartbeat(hbCtx, row.ID)
			}
		}
	}()
	datasetID, rep, err := b.build(ctx, row)
	if err != nil {
		b.logger().Error("dataset build failed", "build_id", row.ID, "err", err)
		b.finish(ctx, row.ID, map[string]any{"status": "failed", "error": truncate(err.Error(), 900)})
		return
	}
	b.finish(ctx, row.ID, map[string]any{"status": "done", "dataset_id": datasetID, "report": rep})
}

func (b *Builder) finish(ctx context.Context, id string, patch map[string]any) {
	patch["finished_at"] = b.now().UTC().Format(time.RFC3339)
	for attempt := 0; attempt < 3; attempt++ {
		st, body, err := b.sb(ctx, http.MethodPatch, "dataset_builds?id=eq."+url.QueryEscape(id), patch, "return=minimal", nil)
		if err == nil && st/100 == 2 {
			return
		}
		b.logger().Warn("could not record the build result, retrying", "build_id", id, "status", st, "err", err, "body", truncate(string(body), 200))
		time.Sleep(time.Duration(attempt+1) * time.Second)
	}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

func (b *Builder) build(ctx context.Context, row BuildRow) (string, *Report, error) {
	p, err := ParseParams(row.Params)
	if err != nil {
		return "", nil, err
	}
	if !uuidRE.MatchString(row.OrgID) || !uuidRE.MatchString(row.ProjectID) {
		return "", nil, fmt.Errorf("invalid organization or project id")
	}
	cands, hitLimit, err := b.readCandidates(ctx, row, p)
	if err != nil {
		return "", nil, err
	}
	if p.DropThumbDown || p.OnlyThumbUp {
		ratings, err := b.readRatings(ctx, row.ProjectID)
		if err != nil {
			return "", nil, err
		}
		for i := range cands {
			cands[i].Rating = ratings[cands[i].Sample.RequestID]
		}
	}
	items, rep := Build(cands, p.Opts())
	if hitLimit {
		rep.Warnings = append(rep.Warnings, fmt.Sprintf("There are more samples than one build reads, so only the newest %d were looked at.", b.maxRead()))
	}
	if len(items) == MaxBuildItems {
		rep.Warnings = append(rep.Warnings, fmt.Sprintf("A build holds at most %d examples; the rest were left out.", MaxBuildItems))
	}
	id, err := b.writeDataset(ctx, row, p, items, &rep)
	if err != nil {
		return "", nil, err
	}
	return id, &rep, nil
}

func (b *Builder) maxRead() int {
	if b.MaxRead > 0 {
		return b.MaxRead
	}
	return 30_000
}

type chSample struct {
	RequestID        string             `json:"request_id"`
	CreatedAt        string             `json:"created_at"`
	API              string             `json:"api"`
	Stream           bool               `json:"stream"`
	Model            string             `json:"model"`
	Provider         string             `json:"provider"`
	UseCase          string             `json:"use_case"`
	PromptHash       string             `json:"prompt_hash"`
	SystemHash       string             `json:"system_hash"`
	PromptTokens     int                `json:"prompt_tokens"`
	CompletionTokens int                `json:"completion_tokens"`
	Messages         string             `json:"messages"`
	Answer           string             `json:"answer"`
	MaskCounts       map[string]float64 `json:"mask_counts"`
	Score            *float64           `json:"score"`
}

// readCandidates reads the newest samples that match the request. All values are typed query parameters; the org and project come from
// the claimed build row (written by the database, checked against uuid patterns), never from the request parameters.
func (b *Builder) readCandidates(ctx context.Context, row BuildRow, p Params) ([]Candidate, bool, error) {
	from, to := p.Window(b.now().UTC())
	w := []string{"s.org_id = {org:UUID}", "s.project_id = {project:UUID}", "s.created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC')"}
	params := map[string]string{"org": row.OrgID, "project": row.ProjectID, "from": from.UTC().Format(time.RFC3339)}
	if !to.IsZero() {
		w = append(w, "s.created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')")
		params["to"] = to.UTC().Format(time.RFC3339)
	}
	if p.Model != "" {
		w, params["model"] = append(w, "s.model = {model:String}"), p.Model
	}
	if p.UseCase != "" {
		w, params["usecase"] = append(w, "s.use_case = {usecase:String}"), p.UseCase
	}
	if p.API != "" {
		w, params["api"] = append(w, "s.api = {api:String}"), p.API
	}
	limit := b.maxRead()
	sql := fmt.Sprintf(`SELECT s.request_id AS request_id, toString(s.created_at) AS created_at, s.api AS api, s.stream AS stream, s.model AS model, s.provider AS provider,
  s.use_case AS use_case, s.prompt_hash AS prompt_hash, s.system_hash AS system_hash, s.prompt_tokens AS prompt_tokens, s.completion_tokens AS completion_tokens,
  s.messages AS messages, s.answer AS answer, s.mask_counts AS mask_counts, q.score AS score
FROM gateway.training_samples AS s FINAL LEFT JOIN (
  SELECT request_id, avg(score) AS score FROM gateway.quality_scores WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND score IS NOT NULL GROUP BY request_id
) AS q ON q.request_id = s.request_id
WHERE %s ORDER BY s.created_at DESC, s.request_id DESC LIMIT %d SETTINGS join_use_nulls = 1`, strings.Join(w, " AND "), limit+1)
	body, err := b.CH.Query(ctx, sql, params)
	if err != nil {
		return nil, false, fmt.Errorf("could not read the collected samples: %w", err)
	}
	var out []Candidate
	for _, line := range bytes.Split(body, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var r chSample
		if err := json.Unmarshal(line, &r); err != nil {
			return nil, false, fmt.Errorf("could not read a collected sample: %w", err)
		}
		var msgs []Message
		if json.Unmarshal([]byte(r.Messages), &msgs) != nil || len(msgs) == 0 || len(msgs) > 200 {
			continue // an unreadable sample cannot be an example
		}
		at, _ := time.Parse("2006-01-02 15:04:05.000", r.CreatedAt)
		mc := map[string]int{}
		for k, v := range r.MaskCounts {
			mc[k] = int(v)
		}
		out = append(out, Candidate{Score: r.Score, Sample: Sample{
			RequestID: r.RequestID, CreatedAt: at.UTC(), OrgID: row.OrgID, ProjectID: row.ProjectID, API: r.API, Stream: r.Stream, Model: r.Model, Provider: r.Provider,
			UseCase: r.UseCase, PromptHash: r.PromptHash, SystemHash: r.SystemHash, PromptTokens: r.PromptTokens, CompletionTokens: r.CompletionTokens,
			Messages: msgs, Answer: r.Answer, MaskCounts: mc,
		}})
	}
	if len(out) > limit {
		return out[:limit], true, nil
	}
	return out, false, nil
}

// readRatings returns the user's thumb per request of the project; a thumbs-down wins over a thumbs-up on the same request.
func (b *Builder) readRatings(ctx context.Context, projectID string) (map[string]string, error) {
	out := map[string]string{}
	const page = 1000
	for off := 0; off < 200_000; off += page {
		st, body, err := b.sb(ctx, http.MethodGet, "feedback?project_id=eq."+url.QueryEscape(projectID)+"&rating=not.is.null&select=request_id,rating&order=id&limit="+fmt.Sprint(page)+"&offset="+fmt.Sprint(off), nil, "", nil)
		if err != nil {
			return nil, err
		}
		if st != http.StatusOK {
			return nil, sbErr("read thumbs", st, body)
		}
		var rows []struct {
			RequestID string `json:"request_id"`
			Rating    int    `json:"rating"`
		}
		if err := json.Unmarshal(body, &rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			if r.Rating == -1 {
				out[r.RequestID] = "down"
			} else if out[r.RequestID] != "down" {
				out[r.RequestID] = "up"
			}
		}
		if len(rows) < page {
			break
		}
	}
	return out, nil
}

// writeDataset creates the next version of the dataset, writes the items in batches and stores the report. If anything fails after the
// dataset row exists, the dataset (and with it its items) is deleted again: a failed build leaves nothing behind.
func (b *Builder) writeDataset(ctx context.Context, row BuildRow, p Params, items []Item, rep *Report) (string, error) {
	var id string
	var err error
	for attempt := 0; attempt < 3 && id == ""; attempt++ { // another build of the same name may take the version number first
		id, err = b.createDataset(ctx, row, p)
		if err != nil {
			return "", err
		}
	}
	if id == "" {
		return "", fmt.Errorf("could not reserve a version number for the dataset")
	}
	cleanup := func(cause error) (string, error) {
		_, _, _ = b.sb(context.WithoutCancel(ctx), http.MethodDelete, "datasets?id=eq."+url.QueryEscape(id), nil, "return=minimal", nil)
		return "", cause
	}
	for start := 0; start < len(items); start += itemBatch {
		end := min(start+itemBatch, len(items))
		batch := make([]map[string]any, 0, end-start)
		for _, it := range items[start:end] {
			s := it.Sample
			label := any(nil)
			if s.UseCase != "" {
				label = truncate(s.UseCase, 100)
			}
			batch = append(batch, map[string]any{
				"org_id": row.OrgID, "dataset_id": id, "input_messages": s.Messages, "original_answer": s.Answer, "expected_answer": s.Answer,
				"label": label, "included": true, "source_request_id": s.RequestID, "held_out": it.HeldOut,
			})
		}
		st, body, err := b.sb(ctx, http.MethodPost, "dataset_items", batch, "return=minimal", nil)
		if err != nil {
			return cleanup(err)
		}
		if st/100 != 2 {
			return cleanup(sbErr("write examples", st, body))
		}
	}
	st, body, err := b.sb(ctx, http.MethodPatch, "datasets?id=eq."+url.QueryEscape(id), map[string]any{"report": rep}, "return=minimal", nil)
	if err != nil {
		return cleanup(err)
	}
	if st/100 != 2 {
		return cleanup(sbErr("store the report", st, body))
	}
	return id, nil
}

// createDataset inserts the dataset row as the next version of (project, name); it returns "" when the version number was taken meanwhile.
func (b *Builder) createDataset(ctx context.Context, row BuildRow, p Params) (string, error) {
	st, body, err := b.sb(ctx, http.MethodGet, "datasets?project_id=eq."+url.QueryEscape(row.ProjectID)+"&name=eq."+url.QueryEscape(row.Name)+"&select=id,version&order=version.desc&limit=1", nil, "", nil)
	if err != nil {
		return "", err
	}
	if st != http.StatusOK {
		return "", sbErr("find the previous version", st, body)
	}
	var prev []struct {
		ID      string `json:"id"`
		Version int    `json:"version"`
	}
	if err := json.Unmarshal(body, &prev); err != nil {
		return "", err
	}
	version, parent := 1, any(nil)
	if len(prev) > 0 {
		version, parent = prev[0].Version+1, prev[0].ID
	}
	src, _ := json.Marshal(map[string]any{"kind": "training_samples", "build_id": row.ID, "range": p.Range, "model": p.Model, "use_case": p.UseCase, "api": p.API, "max_items": p.MaxItems})
	st, body, err = b.sb(ctx, http.MethodPost, "datasets", map[string]any{
		"org_id": row.OrgID, "project_id": row.ProjectID, "name": row.Name, "version": version, "parent_id": parent, "purpose": "training", "source": json.RawMessage(src),
	}, "return=representation", nil)
	if err != nil {
		return "", err
	}
	if st == http.StatusConflict {
		return "", nil
	}
	if st/100 != 2 {
		return "", sbErr("create the dataset", st, body)
	}
	var created []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &created); err != nil || len(created) == 0 {
		return "", fmt.Errorf("the database did not return the new dataset")
	}
	return created[0].ID, nil
}

// Loop claims and runs builds until ctx ends. idle is how long to wait when there is nothing to do.
func (b *Builder) Loop(ctx context.Context, worker string, idle time.Duration) {
	for ctx.Err() == nil {
		row, err := b.Claim(ctx, worker)
		switch {
		case err != nil:
			b.logger().Warn("could not look for builds", "err", err)
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		case row == nil:
			select {
			case <-ctx.Done():
			case <-time.After(idle):
			}
		default:
			b.logger().Info("dataset build started", "build_id", row.ID, "name", row.Name)
			func() {
				defer func() {
					if r := recover(); r != nil { // a bug must fail the build, never kill the worker
						b.logger().Error("dataset build panicked", "build_id", row.ID, "panic", r)
						b.finish(context.WithoutCancel(ctx), row.ID, map[string]any{"status": "failed", "error": "The build stopped unexpectedly."})
					}
				}()
				b.Run(ctx, *row)
			}()
		}
	}
}
