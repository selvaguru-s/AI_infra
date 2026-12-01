package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/selection"
)

// module 3.3d: POST /admin/v1/explain-model, the dashboard's "Why this model?" tester. A dry run of model selection with
// exactly the code live requests use (selectModel); no provider is called and nothing is logged or billed.

// SelectionSource loads selection settings for the tester (keystore.SupabaseSource implements it).
type SelectionSource interface {
	KeyByID(ctx context.Context, orgID, keyID string) (*keystore.KeyInfo, error)
	ProjectSelection(ctx context.Context, orgID, projectID string) (keystore.Selection, error)
}

type explainBody struct {
	OrgID     string `json:"org_id"`
	ProjectID string `json:"project_id"`
	KeyID     string `json:"key_id"` // optional: explain for this API key (its agent, key rules and allowlist)
	Model     string `json:"model"`
	Agent     string `json:"agent"`  // optional X-Agent header
	Prompt    string `json:"prompt"` // optional sample user message: for an auto decision the router scores the candidates for it (module 3.13c)
	Goal      string `json:"goal"`   // optional x-gateway-goal header
}

func (d Deps) explainModel(w http.ResponseWriter, r *http.Request) {
	if d.Selections == nil {
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "explain_unavailable", "The model tester is not available on this gateway.")
		return
	}
	jwt := bearerOf(r)
	if jwt == "" {
		writeErrorCode(w, r, http.StatusUnauthorized, kindAuth, "invalid_session", "Sign in and send your session token as 'Authorization: Bearer <jwt>'.")
		return
	}
	var in explainBody
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	dec.DisallowUnknownFields()
	err := dec.Decode(&in)
	in.Model, in.Agent = strings.TrimSpace(in.Model), strings.TrimSpace(in.Agent)
	if err != nil || !uuidRE.MatchString(strings.ToLower(in.OrgID)) || !uuidRE.MatchString(strings.ToLower(in.ProjectID)) ||
		(in.KeyID != "" && !uuidRE.MatchString(strings.ToLower(in.KeyID))) || in.Model == "" || len(in.Model) > 200 || len(in.Agent) > 100 || len(in.Prompt) > 4000 || len(in.Goal) > 20 {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", "Body must be {org_id, project_id, model, key_id?, agent?}.")
		return
	}
	org, proj := strings.ToLower(in.OrgID), strings.ToLower(in.ProjectID)
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	status, raw, err := d.Admin.rpc(ctx, "can_view_selection", jwt, map[string]string{"p_org": org})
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
		writeErrorCode(w, r, http.StatusForbidden, kindForbidden, "forbidden", "You cannot view model selection for this organization.")
		return
	}

	var keyID string
	var allow []string
	var sel keystore.Selection
	if in.KeyID != "" {
		k, err := d.Selections.KeyByID(ctx, org, strings.ToLower(in.KeyID))
		switch {
		case errors.Is(err, keystore.ErrNotFound) || (err == nil && k.ProjectID != proj):
			writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "key_not_found", "That API key is not in this project.")
			return
		case err != nil:
			writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "settings_unavailable", "Could not load the selection settings right now.")
			return
		}
		keyID, allow, sel = k.ID, k.AllowedModels, k.Selection
	} else {
		sel, err = d.Selections.ProjectSelection(ctx, org, proj)
		switch {
		case errors.Is(err, keystore.ErrNotFound):
			writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "project_not_found", "That project is not in this organization.")
			return
		case err != nil:
			writeErrorCode(w, r, http.StatusBadGateway, kindUpstream, "settings_unavailable", "Could not load the selection settings right now.")
			return
		}
	}
	decision, serr := d.selectModel(org, keyID, proj, allow, sel, in.Model, in.Agent, strings.ToLower(strings.TrimSpace(in.Goal)), 0, func(m *catalog.Model) bool { return m.Capabilities.Chat }, false)
	out := map[string]any{"object": "selection.explanation", "decision": decision, "error": nil}
	if serr == nil && decision.Mode == selection.ModeAuto && decision.Model == "" && strings.TrimSpace(in.Prompt) != "" {
		// a dry run of the router for this sample prompt: the same planning code as a live request, without sessions or logging
		ak := &keystore.KeyInfo{OrgID: org, ProjectID: proj, ID: keyID, AllowedModels: allow}
		msgs, _ := json.Marshal(map[string]any{"model": "auto", "messages": []map[string]string{{"role": "user", "content": in.Prompt}}})
		plan, perr := d.planAuto(ctx, ak, &decision, "chat", msgs, "")
		if perr != nil {
			serr = perr
		} else {
			applyAuto(&decision, plan, plan.res.Chosen, false, "")
			out["routing"] = recordOf(plan, &decision, plan.res.Chosen, false, "")
		}
		out["decision"] = decision
	}
	if serr != nil {
		out["error"] = map[string]any{"status": serr.Status, "code": serr.Code, "message": serr.Message}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(out)
}
