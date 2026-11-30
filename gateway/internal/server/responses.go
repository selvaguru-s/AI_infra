package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/responses"
)

func nativeResponses(p providers.Provider) (providers.ResponsesNative, bool) {
	n, ok := p.(providers.ResponsesNative)
	return n, ok && n.SupportsResponses()
}

// POST /v1/responses (OpenAI Responses API, stateless). A route whose provider serves the Responses
// API itself (OpenAI, Azure v1) gets the request natively; every other provider is reached by
// translating to chat completions and back. State is never stored or referenced (see package responses).
func (d Deps) responses(w http.ResponseWriter, r *http.Request) {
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
	if body, ok = d.guardInput(w, r, guard.APIResponses, body); !ok { // Phase 4 G4
		return
	}
	req, err := responses.Parse(body)
	if err != nil {
		var re *chat.RequestError
		errors.As(err, &re)
		writeErrorCode(w, r, http.StatusBadRequest, kindBadRequest, "invalid_request", re.Msg)
		return
	}
	setAuto(r, "responses", body)
	model, ok := d.resolveModel(w, r, key, req.Model)
	if !ok {
		return
	}
	cands := d.candidates(r.Context(), key, model, canStream(req.Stream))
	if len(cands) == 0 {
		d.noRoute(w, r, model)
		return
	}
	rid := gwctx.RequestID(r.Context())

	tx := &lazyTranslate{fn: func() (*chat.ChatRequest, *httpErr) {
		creq, err := responses.ToChatRequest(req)
		if err != nil {
			var re *chat.RequestError
			errors.As(err, &re)
			return nil, &httpErr{http.StatusBadRequest, "invalid_request", re.Msg}
		}
		if e := featureError(model, creq); e != nil {
			return nil, e
		}
		return creq, nil
	}}
	if _, native := nativeResponses(cands[0].prov); !native { // first choice needs translation: refuse early
		if _, e := tx.get(); e != nil {
			writeErrorCode(w, r, e.status, kindBadRequest, e.code, e.msg)
			return
		}
	} else if creq, err := responses.ToChatRequest(req); err == nil {
		// a native route still must not receive what the MODEL cannot do (images or tools for a text-only model): refuse before any provider call.
		// A request the chat form cannot express (Responses-only features) is left to the provider.
		if e := featureError(model, creq); e != nil {
			writeErrorCode(w, r, e.status, kindBadRequest, e.code, e.msg)
			return
		}
	}

	if d.cacheLookup(w, r, "responses", body, model, req.Stream) {
		return
	}
	if !d.admit(w, r, body, model, cands, true) {
		return
	}
	if req.Stream {
		d.streamResponses(w, r, req, model, cands, tx, start)
		return
	}
	var out []byte
	var usage chat.Usage
	var provReq string
	t, won, ok := d.exec(r, cands, func(ctx context.Context, a routeAttempt) error {
		if native, isNative := nativeResponses(a.prov); isNative {
			res, err := native.Responses(ctx, providers.ResponsesCall{Req: req, Route: a.route, Cred: a.cred, RequestID: rid})
			if err != nil {
				return err
			}
			out, usage, provReq = res.Body, res.Usage, res.ProviderRequestID
			return nil
		}
		creq, e := tx.get()
		if e != nil {
			return e.asRequestError()
		}
		res, err := a.prov.Chat(ctx, providers.ChatCall{Req: creq, Route: a.route, Cred: a.cred, RequestID: rid, MaxOutputTokens: maxOutput(servedModel(model, a))})
		if err != nil {
			return err
		}
		body, err := responses.FromChatResponse(res.Body, req, d.Now())
		if err != nil {
			return &providers.Error{Provider: a.route.Provider, Kind: providers.KindServer, Message: "unreadable provider response: " + err.Error()}
		}
		out, usage, provReq = body, res.Usage, res.ProviderRequestID
		return nil
	})
	if !ok {
		d.fail(w, r, model, t)
		return
	}
	d.respondOK(w, r, key, "responses", req.Model, model, won, t.tr, out, usage, provReq, start)
}

func (d Deps) streamResponses(w http.ResponseWriter, r *http.Request, req *responses.Request, model *catalog.Model,
	cands []routeAttempt, tx *lazyTranslate, start time.Time) {
	rid := gwctx.RequestID(r.Context())
	d.runStream(w, r, streamPlan{requested: req.Model, model: model, cands: cands, start: start,
		open: func(ctx context.Context, a routeAttempt) (providers.ChatStream, streamFront, error) {
			if native, ok := nativeResponses(a.prov); ok {
				n := 0
				st, err := native.ResponsesStream(ctx, providers.ResponsesCall{Req: req, Route: a.route, Cred: a.cred, RequestID: rid})
				return st, responsesNativeFront{req: req, model: servedModel(model, a).PublicName, n: &n}, err
			}
			creq, e := tx.get()
			if e != nil {
				return nil, nil, e.asRequestError()
			}
			st, err := a.prov.ChatStream(ctx, providers.ChatCall{Req: creq, Route: a.route, Cred: a.cred, RequestID: rid, MaxOutputTokens: maxOutput(servedModel(model, a))})
			return st, responsesTranslatedFront{tr: responses.NewChunksToEvents(req, servedModel(model, a).PublicName, d.Now())}, err
		}})
}
