package server

import (
	"context"
	"errors"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"net/http"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

func canEmbed(p providers.Provider) bool {
	e, ok := p.(providers.Embedder)
	return ok && e.SupportsEmbeddings()
}

// POST /v1/embeddings (OpenAI-compatible). Billed on input tokens only.
func (d Deps) embeddings(w http.ResponseWriter, r *http.Request) {
	if !d.configured() {
		writeError(w, r, http.StatusServiceUnavailable, kindUnavailable, "Model routing is not configured.")
		return
	}
	key := gwctx.Key(r.Context())
	start := d.Now()
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	if body, ok = d.guardInput(w, r, guard.APIEmbeddings, body); !ok { // M3: the input is checked before anything else (and so before the cache), as for chat; a masked body is what gets parsed and sent
		return
	}
	req, err := chat.ParseEmbeddingsRequest(body)
	if err != nil {
		var re *chat.RequestError
		errors.As(err, &re)
		writeError(w, r, http.StatusBadRequest, kindBadRequest, re.Msg)
		return
	}
	model, ok := d.lookupModelFor(w, r, key, req.Model, func(m *catalog.Model) bool { return m.Capabilities.Embeddings && m.EffectiveKind() == "embeddings" })
	if !ok {
		return
	}
	if msg := kindProblem(model, "embeddings"); msg != "" {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "model_not_supported", msg)
		return
	}
	if !model.Capabilities.Embeddings {
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "model_not_supported",
			"The model '"+model.PublicName+"' cannot be used for embeddings.")
		return
	}
	cands := d.candidates(r.Context(), key, model, canEmbed)
	if len(cands) == 0 {
		d.noRoute(w, r, model)
		return
	}
	if d.cacheLookup(w, r, "embeddings", body, model, false) {
		return
	}
	if !d.admit(w, r, body, model, cands, false) {
		return
	}
	var res *providers.EmbeddingsResult
	t, won, ok := d.exec(r, cands, func(ctx context.Context, a routeAttempt) error {
		var err error
		res, err = a.prov.(providers.Embedder).Embeddings(ctx, providers.EmbeddingsCall{Req: req, Route: a.route, Cred: a.cred, RequestID: gwctx.RequestID(r.Context())})
		return err
	})
	if !ok {
		d.fail(w, r, model, t)
		return
	}
	d.respondOK(w, r, key, "embeddings", req.Model, model, won, t.tr, res.Body, res.Usage, res.ProviderRequestID, start)
}
