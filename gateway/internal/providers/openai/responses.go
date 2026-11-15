package openai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/responses"
	"github.com/selva/ai-gateway/gateway/internal/sse"
)

func (a *Adapter) SupportsResponses() bool { return !a.noResponses }

// failedResponse reports an upstream response whose status is "failed".
func (a *Adapter) failedResponse(body []byte) *providers.Error {
	var r struct {
		Status string `json:"status"`
		Error  struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &r) != nil || r.Status != "failed" {
		return nil
	}
	msg := r.Error.Message
	if msg == "" {
		msg = "the upstream response failed"
	}
	return &providers.Error{Provider: a.name, Kind: providers.KindServer, Status: 200, Message: msg, Code: r.Error.Code}
}

// Responses serves POST /v1/responses natively: only the model id changes and storing is forced off.
func (a *Adapter) Responses(ctx context.Context, call providers.ResponsesCall) (*providers.ResponsesResult, error) {
	if a.noResponses {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindServer, Message: "this provider has no Responses API"}
	}
	model := call.Route.ProviderModelID
	resp, err := a.postJSON(ctx, "responses", model, call.Req.NativeBody(model), call.Cred, call.RequestID, false)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, rerr := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if rerr != nil {
		return nil, a.transportError(ctx, rerr)
	}
	if code, msg, isErr := chat.BodyError(body); isErr {
		if code < 400 || code > 599 {
			code = http.StatusBadGateway
		}
		return nil, providers.NewStatusError(a.name, code, "", msg, "")
	}
	if perr := a.failedResponse(body); perr != nil {
		return nil, perr
	}
	usage, ok := responses.ParseUsage(body)
	if !ok {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindServer, Status: 200, Message: "provider returned a response without usage"}
	}
	return &providers.ResponsesResult{Body: body, Usage: usage, ProviderRequestID: resp.Header.Get("x-request-id")}, nil
}

// ResponsesStream opens a native Responses stream.
func (a *Adapter) ResponsesStream(ctx context.Context, call providers.ResponsesCall) (providers.ChatStream, error) {
	if a.noResponses {
		return nil, &providers.Error{Provider: a.name, Kind: providers.KindServer, Message: "this provider has no Responses API"}
	}
	model := call.Route.ProviderModelID
	resp, err := a.postJSON(ctx, "responses", model, call.Req.NativeBody(model), call.Cred, call.RequestID, true)
	if err != nil {
		return nil, err
	}
	return &respStream{name: a.name, ctx: ctx, body: resp.Body, r: sse.NewReader(resp.Body)}, nil
}

type respStream struct {
	name string
	ctx  context.Context
	body io.ReadCloser
	r    *sse.Reader
	done bool
}

func (s *respStream) Close() error { return s.body.Close() }

func (s *respStream) Next() (*providers.StreamChunk, error) {
	if s.done {
		return nil, io.EOF
	}
	ev, err := s.r.Next()
	if err != nil {
		s.done = true
		if err == io.EOF {
			return nil, &providers.Error{Provider: s.name, Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly"}
		}
		return nil, providers.TransportError(s.ctx, s.name, err)
	}
	var t struct {
		Type     string `json:"type"`
		Message  string `json:"message"`
		Code     string `json:"code"`
		Response struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		} `json:"response"`
	}
	_ = json.Unmarshal(ev.Data, &t)
	name := ev.Name
	if t.Type != "" {
		name = t.Type
	}
	switch name {
	case "error":
		s.done = true
		return nil, &providers.Error{Provider: s.name, Kind: providers.KindServer, Message: orDefault(t.Message, "upstream reported an error mid-stream"), Code: t.Code}
	case "response.failed":
		s.done = true
		return nil, &providers.Error{Provider: s.name, Kind: providers.KindServer, Message: orDefault(t.Response.Error.Message, "the upstream response failed"), Code: t.Response.Error.Code}
	case "response.completed", "response.incomplete":
		s.done = true // deliver this terminal event, then EOF
		c := &providers.StreamChunk{Event: name, Data: ev.Data}
		if u, ok := responses.ParseUsage(ev.Data); ok {
			c.Usage = &u
		}
		return c, nil
	}
	return &providers.StreamChunk{Event: name, Data: ev.Data}, nil
}

func orDefault(s, def string) string {
	if s == "" {
		return def
	}
	return s
}
