package evals

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// PostgREST is the Store backed by Supabase with the SERVICE key (it bypasses RLS: every query names the run explicitly, and the
// database guards - immutable setup, unique results, frozen datasets - still apply).
type PostgREST struct {
	URL, ServiceKey string
	Worker          string
	StaleSeconds    int // a running run with no heartbeat for this long is taken over (default 120)
	PerOrg          int // runs one org may have running at once (default 2)
	HC              *http.Client
}

const page = 1000

// Do sends one request to PostgREST with the same retries (other workers reuse the client).
func (p *PostgREST) Do(ctx context.Context, method, path string, body any, prefer string, out any) error {
	return p.do(ctx, method, path, body, prefer, out)
}

// do sends one request. Network errors and 5xx answers are retried a few times with a short pause: every call here is safe to
// repeat (reads, idempotent PATCHes, results with ignore-duplicates), and one blip of the hosted database must not end a run.
func (p *PostgREST) do(ctx context.Context, method, path string, body any, prefer string, out any) error {
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return err
		}
	}
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 400 * time.Millisecond):
			}
		}
		retry, err := p.once(ctx, method, path, payload, prefer, out)
		if err == nil || !retry {
			return err
		}
		lastErr = err
	}
	return lastErr
}

func (p *PostgREST) once(ctx context.Context, method, path string, payload []byte, prefer string, out any) (retry bool, err error) {
	var rd io.Reader
	if payload != nil {
		rd = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.URL, "/")+"/rest/v1/"+path, rd)
	if err != nil {
		return false, err
	}
	req.Header.Set("apikey", p.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+p.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	hc := p.HC
	if hc == nil {
		hc = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return ctx.Err() == nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if resp.StatusCode/100 != 2 {
		return resp.StatusCode >= 500, fmt.Errorf("supabase %s %s: %d %.300s", method, strings.SplitN(path, "?", 2)[0], resp.StatusCode, raw)
	}
	if out != nil && len(raw) > 0 {
		return false, json.Unmarshal(raw, out)
	}
	return false, nil
}

func (p *PostgREST) Claim(ctx context.Context) (*Run, error) {
	stale, perOrg := p.StaleSeconds, p.PerOrg
	if stale <= 0 {
		stale = 120
	}
	if perOrg <= 0 {
		perOrg = 2
	}
	var rows []Run
	if err := p.do(ctx, http.MethodPost, "rpc/eval_claim_run", map[string]any{"p_worker": p.Worker, "p_stale_seconds": stale, "p_per_org": perOrg}, "", &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 || rows[0].ID == "" {
		return nil, nil
	}
	return &rows[0], nil
}

func (p *PostgREST) Items(ctx context.Context, run Run) ([]Item, error) {
	var all []Item
	for off := 0; ; off += page {
		var rows []Item
		held := ""
		if run.HeldOutOnly {
			held = "&held_out=eq.true"
		}
		q := fmt.Sprintf("dataset_items?select=id,input_messages,original_answer,expected_answer&dataset_id=eq.%s&included=eq.true%s&order=created_at.asc,id.asc&limit=%d&offset=%d", url.QueryEscape(run.DatasetID), held, page, off)
		if err := p.do(ctx, http.MethodGet, q, nil, "", &rows); err != nil {
			return nil, err
		}
		all = append(all, rows...)
		if len(rows) < page {
			return all, nil
		}
	}
}

func (p *PostgREST) Existing(ctx context.Context, runID string) ([]Existing, error) {
	var all []Existing
	for off := 0; ; off += page {
		var rows []Existing
		q := fmt.Sprintf("eval_results?select=item_id,model,cost_usd,judge_cost_usd,prompt_tokens,completion_tokens,error,judge_error&run_id=eq.%s&order=id.asc&limit=%d&offset=%d", url.QueryEscape(runID), page, off)
		if err := p.do(ctx, http.MethodGet, q, nil, "", &rows); err != nil {
			return nil, err
		}
		all = append(all, rows...)
		if len(rows) < page {
			return all, nil
		}
	}
}

func (p *PostgREST) State(ctx context.Context, runID string) (RunState, error) {
	var rows []RunState
	if err := p.do(ctx, http.MethodGet, "eval_runs?select=status,cancel_requested&id=eq."+url.QueryEscape(runID), nil, "", &rows); err != nil {
		return RunState{}, err
	}
	if len(rows) == 0 {
		return RunState{Status: "deleted"}, nil
	}
	return rows[0], nil
}

// Save inserts one result; a repeat of (run, item, model) is ignored, which is what makes resuming safe.
func (p *PostgREST) Save(ctx context.Context, r Result) error {
	return p.do(ctx, http.MethodPost, "eval_results?on_conflict=run_id,item_id,model", r, "resolution=ignore-duplicates,return=minimal", nil)
}

func (p *PostgREST) Progress(ctx context.Context, runID string, done int, t Totals) error {
	return p.do(ctx, http.MethodPatch, "eval_runs?id=eq."+url.QueryEscape(runID), map[string]any{"progress_done": done, "totals": t, "heartbeat_at": time.Now().UTC().Format(time.RFC3339Nano)}, "return=minimal", nil)
}

func (p *PostgREST) Finish(ctx context.Context, runID, status, errMsg string, done int, t Totals) error {
	body := map[string]any{"status": status, "progress_done": done, "totals": t, "finished_at": time.Now().UTC().Format(time.RFC3339Nano)}
	if errMsg != "" {
		body["error"] = clip(errMsg, 2000)
	}
	return p.do(ctx, http.MethodPatch, "eval_runs?id=eq."+url.QueryEscape(runID)+"&status=eq.running", body, "return=minimal", nil)
}

