package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/gwctx"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// POST /v1/messages (Anthropic Messages API, caller side only). Every provider speaks OpenAI chat
// completions, so the request is translated to the canonical format and the reply is translated back
// to an Anthropic message.
func (d Deps) messages(w http.ResponseWriter, r *http.Request) {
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
	if body, ok = d.guardInput(w, r, guard.APIMessages, body); !ok { // Phase 4 G4
		return
	}
	mreq, err := ant.ParseMessagesRequest(body)
	if err != nil {
		var re *chat.RequestError
		errors.As(err, &re)
		writeError(w, r, http.StatusBadRequest, kindBadRequest, re.Msg)
		return
	}
	setAuto(r, "messages", body)
	model, ok := d.resolveModel(w, r, key, mreq.Model)
	if !ok {
		return
	}
	cands := d.candidates(r.Context(), key, model, canStream(mreq.Stream))
	if len(cands) == 0 {
		d.noRoute(w, r, model)
		return
	}
	rid := gwctx.RequestID(r.Context())

	// translation to the canonical format is only needed for non-Claude routes; done at most once
	tx := &lazyTranslate{fn: func() (*chat.ChatRequest, *httpErr) {
		creq, err := ant.ToChatRequest(mreq)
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
	if _, e := tx.get(); e != nil { // refuse early, before any provider is called
		writeErrorCode(w, r, e.status, kindBadRequest, e.code, e.msg)
		return
	}

	if d.cacheLookup(w, r, "messages", body, model, mreq.Stream) {
		return
	}
	if !d.admit(w, r, body, model, cands, true) {
		return
	}
	if mreq.Stream {
		d.streamMessages(w, r, mreq, model, cands, tx, start)
		return
	}
	var out []byte
	var usage chat.Usage
	var provReq string
	t, won, ok := d.exec(r, cands, func(ctx context.Context, a routeAttempt) error {
		creq, e := tx.get()
		if e != nil {
			return e.asRequestError()
		}
		res, err := a.prov.Chat(ctx, providers.ChatCall{Req: creq, Route: a.route, Cred: a.cred, RequestID: rid, MaxOutputTokens: maxOutput(servedModel(model, a))})
		if err != nil {
			return err
		}
		body, err := ant.FromChatResponse(res.Body, mreq.Model)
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
	d.respondOK(w, r, key, "anthropic", mreq.Model, model, won, t.tr, out, usage, provReq, start)
}

// streamMessages serves stream:true on /v1/messages: OpenAI chunks from the provider are converted to Anthropic events.
func (d Deps) streamMessages(w http.ResponseWriter, r *http.Request, mreq *ant.MessagesRequest, model *catalog.Model,
	cands []routeAttempt, tx *lazyTranslate, start time.Time) {
	rid := gwctx.RequestID(r.Context())
	d.runStream(w, r, streamPlan{requested: mreq.Model, model: model, cands: cands, start: start,
		open: func(ctx context.Context, a routeAttempt) (providers.ChatStream, streamFront, error) {
			creq, e := tx.get()
			if e != nil {
				return nil, nil, e.asRequestError()
			}
			st, err := a.prov.ChatStream(ctx, providers.ChatCall{Req: creq, Route: a.route, Cred: a.cred, RequestID: rid, MaxOutputTokens: maxOutput(servedModel(model, a))})
			return st, anthropicTranslatedFront{tr: ant.NewChunksToEvents(mreq.Model)}, err
		}})
}
