package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// TrainingStore deletes collected training samples; training.Admin satisfies it. nil = the endpoint answers 503.
type TrainingStore interface {
	DeleteSamples(ctx context.Context, orgID, projectID, requestID string) error
}

type trainingDeleteBody struct {
	OrgID     string `json:"org_id"`
	ProjectID string `json:"project_id"`
	RequestID string `json:"request_id"` // empty = every sample of the project
}

// POST /admin/v1/training/delete: a signed-in owner or admin deletes one training sample or all samples of a project. Called by the
// dashboard SERVER with the user's session token; the role is checked by Supabase with that token (can_manage_training), and the
// ClickHouse statement always carries the org, so a project of another org matches nothing.
func (d Deps) trainingDelete(w http.ResponseWriter, r *http.Request) {
	if d.TrainingStore == nil {
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "training_unavailable", "Training data is not available on this gateway.")
		return
	}
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	var in trainingDeleteBody
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || !uuidRE.MatchString(strings.ToLower(in.OrgID)) || !uuidRE.MatchString(strings.ToLower(in.ProjectID)) ||
		(in.RequestID != "" && !requestIDRE.MatchString(in.RequestID)) {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "Body must be {org_id, project_id, request_id?}.")
		return
	}
	org, project := strings.ToLower(in.OrgID), strings.ToLower(in.ProjectID)
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	status, raw, err := d.Admin.rpc(ctx, "can_manage_training", jwt, map[string]string{"p_org": org})
	switch {
	case err != nil || (status != http.StatusOK && status != http.StatusUnauthorized && status != http.StatusForbidden):
		writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "auth_backend_unavailable", "Could not check your permissions right now.")
		return
	case status != http.StatusOK:
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Your session is invalid or has expired.")
		return
	}
	var allowed bool
	if json.Unmarshal(bytes.TrimSpace(raw), &allowed) != nil || !allowed {
		writeErrorCode(w, r, http.StatusForbidden, kindForbidden, "forbidden", "Only owners and admins can delete training data.")
		return
	}
	if err := d.TrainingStore.DeleteSamples(ctx, org, project, in.RequestID); err != nil {
		d.Log.Error("training data not deleted", "org_id", org, "project_id", project, "err", err)
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "training_unavailable", "The training data could not be deleted right now. Please retry.")
		return
	}
	scope := "project"
	if in.RequestID != "" {
		scope = "sample"
	}
	d.Log.Info("training data deleted", "org_id", org, "project_id", project, "scope", scope, "request_id", in.RequestID, "user", jwtSubject(jwt))
	writeFeedbackJSON(w, http.StatusOK, map[string]any{"object": "training.deleted", "scope": scope})
}
