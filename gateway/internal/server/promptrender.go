package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/prompts"
	"github.com/selva/ai-gateway/gateway/internal/trace"
)

// PromptResolver finds a stored prompt version (module 3.7b); *prompts.Store satisfies it. nil = stored prompts are off.
type PromptResolver interface {
	Resolve(ctx context.Context, org, project string, ref prompts.Ref) (*prompts.Version, error)
}

// renderPrompt turns a chat request that names a stored prompt ("prompt" object or x-gateway-prompt header) into an ordinary chat
// body. Requests without a reference pass through untouched. It writes the error response itself and returns ok=false on failure.
func (d Deps) renderPrompt(w http.ResponseWriter, r *http.Request, body []byte) ([]byte, bool) {
	ref, vars, used, err := prompts.Reference(body, r.Header.Get("x-gateway-prompt"))
	if err != nil {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_prompt_reference", err.Error())
		return nil, false
	}
	if !used {
		return body, true
	}
	if d.Prompts == nil {
		writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "prompts_unavailable", "Stored prompts are not available on this gateway.")
		return nil, false
	}
	key := gwctx.Key(r.Context())
	sp := trace.From(r.Context()).Start("prompt.render", "", "prompt.slug", ref.Slug)
	v, err := d.Prompts.Resolve(r.Context(), key.OrgID, key.ProjectID, ref)
	if err != nil {
		sp.End("error", "result", err.Error())
		if errors.Is(err, prompts.ErrNotFound) {
			writeErrorCode(w, r, http.StatusNotFound, kindNotFound, "prompt_not_found", "No prompt '"+ref.Slug+"' with that label or version exists in this project.")
		} else {
			d.Log.Error("prompt lookup failed", "request_id", gwctx.RequestID(r.Context()), "error", err)
			writeErrorCode(w, r, http.StatusServiceUnavailable, kindUnavailable, "prompts_unavailable", "Stored prompts are temporarily unavailable. Try again.")
		}
		return nil, false
	}
	out, err := prompts.Apply(body, v, vars)
	if err != nil {
		sp.End("error", "result", "bad_request")
		var re *prompts.RequestError
		msg := "Could not render the prompt."
		if errors.As(err, &re) {
			msg = re.Msg
		}
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_prompt", msg)
		return nil, false
	}
	sp.End("ok", "prompt.version", strconv.Itoa(v.Version))
	if rec := recOf(r); rec != nil {
		rec.PromptID, rec.PromptVersion = v.PromptID, v.Version
	}
	w.Header().Set("x-gateway-prompt-version", strconv.Itoa(v.Version))
	return out, true
}
