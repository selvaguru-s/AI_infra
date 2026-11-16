package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/selva/ai-gateway/gateway/internal/feedback"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
)

// module 3.2a: POST /v1/feedback and GET /v1/feedback/{request_id}

var requestIDRE = regexp.MustCompile(`^req_[0-9a-f]{24}$`)

type feedbackBody struct {
	RequestID string          `json:"request_id"`
	Rating    json.RawMessage `json:"rating"` // "up" | "down" | 1 | -1
	Score     *float64        `json:"score"`  // 0..1
	Comment   *string         `json:"comment"`
	Labels    json.RawMessage `json:"labels"` // a JSON object, at most 4 KB
}

// parseRating accepts "up"/"down" (also "thumbs_up"/"thumbs_down") and 1/-1.
func parseRating(raw json.RawMessage) (*int, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, true
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		switch strings.ToLower(s) {
		case "up", "thumbs_up", "positive":
			v := 1
			return &v, true
		case "down", "thumbs_down", "negative":
			v := -1
			return &v, true
		}
		return nil, false
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil && (n == 1 || n == -1) {
		v := int(n)
		return &v, true
	}
	return nil, false
}

func (d Deps) feedbackReady(w http.ResponseWriter, r *http.Request) bool {
	if d.Feedback == nil || d.Owners == nil {
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "feedback_unavailable", "Feedback is not available on this gateway.")
		return false
	}
	return true
}

// owner checks that the request belongs to the caller's org; it writes the error itself.
func (d Deps) feedbackOwner(w http.ResponseWriter, r *http.Request, requestID string) (string, bool) {
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	proj, found, err := d.Owners.Lookup(ctx, gwctx.Key(r.Context()).OrgID, requestID)
	switch {
	case errors.Is(err, feedback.ErrUnavailable) || err != nil:
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "feedback_unavailable", "We could not check this request right now. Please retry.")
		return "", false
	case !found: // also for another org's request: the caller must not learn that it exists
		writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "request_not_found",
			"No successful request with this id was found for your organization. Use the x-request-id header of a response.")
		return "", false
	}
	return proj, true
}

func (d Deps) postFeedback(w http.ResponseWriter, r *http.Request) {
	if !d.feedbackReady(w, r) {
		return
	}
	var in feedbackBody
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	dec.DisallowUnknownFields()
	bad := func(msg string) { writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", msg) }
	if err := dec.Decode(&in); err != nil {
		bad("Body must be a JSON object: {request_id, rating: \"up\"|\"down\" (or score 0..1), comment?, labels?}.")
		return
	}
	if !requestIDRE.MatchString(in.RequestID) {
		bad("'request_id' must be the x-request-id of one of your responses (req_ followed by 24 hex characters).")
		return
	}
	rating, ok := parseRating(in.Rating)
	if !ok {
		bad("'rating' must be \"up\", \"down\", 1 or -1.")
		return
	}
	if in.Score != nil && (math.IsNaN(*in.Score) || *in.Score < 0 || *in.Score > 1) {
		bad("'score' must be a number from 0 to 1.")
		return
	}
	if rating == nil && in.Score == nil {
		bad("Send 'rating' (\"up\" or \"down\") or 'score' (0 to 1).")
		return
	}
	score := 0.0
	switch {
	case in.Score != nil:
		score = math.Round(*in.Score*1000) / 1000
	case *rating == 1:
		score = 1
	}
	comment := ""
	if in.Comment != nil {
		comment = strings.TrimSpace(*in.Comment)
		if utf8.RuneCountInString(comment) > 2000 {
			bad("'comment' can be at most 2,000 characters.")
			return
		}
	}
	labels := bytes.TrimSpace(in.Labels)
	if len(labels) > 0 && string(labels) != "null" {
		var obj map[string]any
		if json.Unmarshal(labels, &obj) != nil || len(labels) > 4096 {
			bad("'labels' must be a JSON object of at most 4 KB.")
			return
		}
	} else {
		labels = nil
	}
	proj, ok := d.feedbackOwner(w, r, in.RequestID)
	if !ok {
		return
	}
	key := gwctx.Key(r.Context())
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	row, err := d.Feedback.Upsert(ctx, feedback.Input{OrgID: key.OrgID, ProjectID: proj, RequestID: in.RequestID, KeyID: key.ID,
		Rating: rating, Score: score, Comment: comment, Labels: labels})
	if err != nil {
		d.Log.Error("feedback not stored", "request_id", gwctx.RequestID(r.Context()), "err", err)
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "feedback_unavailable", "Your feedback could not be saved right now. Please retry.")
		return
	}
	writeFeedbackJSON(w, http.StatusOK, feedbackObject(row))
}

func (d Deps) getFeedback(w http.ResponseWriter, r *http.Request) {
	if !d.feedbackReady(w, r) {
		return
	}
	id := r.PathValue("request_id")
	if !requestIDRE.MatchString(id) {
		writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "request_not_found", "No request with this id was found for your organization.")
		return
	}
	if _, ok := d.feedbackOwner(w, r, id); !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	rows, err := d.Feedback.List(ctx, gwctx.Key(r.Context()).OrgID, id)
	if err != nil {
		d.Log.Error("feedback not read", "request_id", gwctx.RequestID(r.Context()), "err", err)
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "feedback_unavailable", "Feedback could not be read right now. Please retry.")
		return
	}
	data := make([]any, len(rows))
	for i, row := range rows {
		data[i] = feedbackObject(row)
	}
	writeFeedbackJSON(w, http.StatusOK, map[string]any{"object": "list", "request_id": id, "data": data})
}

func feedbackObject(row feedback.Row) map[string]any {
	var rating any
	if row.Rating != nil {
		rating = map[int]string{1: "up", -1: "down"}[*row.Rating]
	}
	labels := row.Labels
	if len(labels) == 0 {
		labels = json.RawMessage("{}")
	}
	return map[string]any{"object": "feedback", "id": row.ID, "request_id": row.RequestID, "rating": rating, "score": row.Score,
		"comment": row.Comment, "labels": labels, "source": row.Source, "created_at": row.CreatedAt, "updated_at": row.UpdatedAt}
}

func writeFeedbackJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
