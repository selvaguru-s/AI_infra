// Package feedback stores thumbs up/down (or a 0..1 score) on individual requests (module 3.2a, POST /v1/feedback).
//
// Feedback is only accepted for a request that belongs to the caller's org. Request ids are never trusted from the
// caller alone: Owners looks the request up, first in a short-lived Redis entry the gateway writes after every
// successful request (it covers the seconds before the log reaches ClickHouse), then in ClickHouse.
package feedback

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// OwnerTTL is how long the Redis ownership entry lives; older requests are found in ClickHouse.
const OwnerTTL = time.Hour

var ErrUnavailable = errors.New("feedback: request lookup unavailable")

func ownerKey(requestID string) string { return "gw:reqown:" + requestID }

// Owners finds which org and project a request belongs to. It is also a reqlog.Sink: emitting a finished request
// records its owner (successful requests only; nobody rates an error).
type Owners struct {
	RDB *redis.Client
	// ClickHouse (optional; without it feedback is accepted for OwnerTTL after the request): read-only HTTP access.
	CHURL, CHUser, CHPassword string
	HC                        *http.Client

	ch      chan reqlog.Record
	started atomic.Bool
	Dropped atomic.Int64
}

// Emit never blocks the request path: a full queue drops the entry (the ClickHouse lookup still finds it later).
func (o *Owners) Emit(r reqlog.Record) {
	if o.RDB == nil || r.RequestID == "" || r.OrgID == "" || r.Status >= 400 {
		return
	}
	if o.started.CompareAndSwap(false, true) {
		o.ch = make(chan reqlog.Record, 10_000)
		go o.run()
	}
	select {
	case o.ch <- r:
	default:
		o.Dropped.Add(1)
	}
}

func (o *Owners) run() {
	for r := range o.ch {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		if err := o.RDB.Set(ctx, ownerKey(r.RequestID), r.OrgID+"|"+r.ProjectID, OwnerTTL).Err(); err != nil {
			slog.Debug("request owner not recorded", "err", err)
		}
		cancel()
	}
}

// Remember records the owner synchronously (tests and callers that need it immediately).
func (o *Owners) Remember(ctx context.Context, requestID, org, project string) error {
	return o.RDB.Set(ctx, ownerKey(requestID), org+"|"+project, OwnerTTL).Err()
}

// Lookup returns the request's project if it belongs to org. found=false means "no such request in this org" (also
// when it belongs to another org: callers must not be able to tell the difference). ErrUnavailable means nothing
// could be checked.
func (o *Owners) Lookup(ctx context.Context, org, requestID string) (project string, found bool, err error) {
	redisOK := false
	if o.RDB != nil {
		v, rerr := o.RDB.Get(ctx, ownerKey(requestID)).Result()
		switch {
		case rerr == nil:
			redisOK = true
			if owner, p, ok := strings.Cut(v, "|"); ok && owner == org {
				return p, true, nil
			} else if ok {
				return "", false, nil // known request of another org
			}
		case errors.Is(rerr, redis.Nil):
			redisOK = true
		}
	}
	if o.CHURL == "" {
		if redisOK {
			return "", false, nil
		}
		return "", false, ErrUnavailable
	}
	p, found, cerr := o.clickhouse(ctx, org, requestID)
	if cerr != nil {
		return "", false, ErrUnavailable
	}
	return p, found, nil
}

func (o *Owners) clickhouse(ctx context.Context, org, requestID string) (string, bool, error) {
	qs := url.Values{"readonly": {"2"}, "max_execution_time": {"5"}, "default_format": {"TSV"},
		"param_org": {org}, "param_id": {requestID}}
	sql := "SELECT toString(project_id) FROM gateway.requests WHERE org_id = {org:UUID} AND request_id = {id:String} AND status < 400 LIMIT 1"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(o.CHURL, "/")+"/?"+qs.Encode(), strings.NewReader(sql))
	if err != nil {
		return "", false, err
	}
	if o.CHUser != "" {
		req.Header.Set("X-ClickHouse-User", o.CHUser)
		req.Header.Set("X-ClickHouse-Key", o.CHPassword)
	}
	hc := o.HC
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", false, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode/100 != 2 || bytes.HasPrefix(b, []byte("Code:")) { // ClickHouse can answer 200 with an error body
		return "", false, fmt.Errorf("clickhouse: %.200s", b)
	}
	p := strings.TrimSpace(string(b))
	return p, p != "", nil
}

// ---- storage (Supabase, service role) ----

// Row is one feedback entry as returned to API callers.
type Row struct {
	ID        string          `json:"id"`
	RequestID string          `json:"request_id"`
	ProjectID string          `json:"project_id"`
	Rating    *int            `json:"rating"`
	Score     float64         `json:"score"`
	Comment   *string         `json:"comment"`
	Labels    json.RawMessage `json:"labels"`
	Source    string          `json:"source"`
	KeyID     *string         `json:"key_id"`
	CreatedAt string          `json:"created_at"`
	UpdatedAt string          `json:"updated_at"`
}

// Input is validated feedback from one key.
type Input struct {
	OrgID, ProjectID, RequestID, KeyID string
	Rating                             *int // -1 | 1 | nil
	Score                              float64
	Comment                            string
	Labels                             json.RawMessage // a JSON object or nil
}

type Store struct {
	URL, ServiceKey string
	HC              *http.Client
}

func (s *Store) do(ctx context.Context, method, path string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(s.URL, "/")+"/rest/v1/"+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("apikey", s.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+s.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	hc := s.HC
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("supabase %s %s: %d %.200s", method, path, resp.StatusCode, raw)
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

const rowCols = "id,request_id,project_id,rating,score,comment,labels,source,key_id,created_at,updated_at"

// Upsert stores (or replaces) this key's feedback for the request.
func (s *Store) Upsert(ctx context.Context, in Input) (Row, error) {
	var labels any
	if len(in.Labels) > 0 {
		labels = in.Labels
	}
	var row Row
	err := s.do(ctx, http.MethodPost, "rpc/feedback_upsert?select="+rowCols, map[string]any{
		"p_org": in.OrgID, "p_project": in.ProjectID, "p_request": in.RequestID, "p_key": in.KeyID,
		"p_rating": in.Rating, "p_score": in.Score, "p_comment": in.Comment, "p_labels": labels,
	}, &row)
	return row, err
}

// List returns the org's feedback for one request, oldest first.
func (s *Store) List(ctx context.Context, org, requestID string) ([]Row, error) {
	q := url.Values{"org_id": {"eq." + org}, "request_id": {"eq." + requestID}, "select": {rowCols}, "order": {"created_at.asc"}, "limit": {"100"}}
	var rows []Row
	err := s.do(ctx, http.MethodGet, "feedback?"+q.Encode(), nil, &rows)
	return rows, err
}
