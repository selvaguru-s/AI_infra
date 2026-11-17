package anthropic

import (
	"context"
	"encoding/json"
	"io"
	"time"

	ant "github.com/selva/ai-gateway/gateway/internal/anthropic"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/sse"
)

// ChatStream serves an OpenAI-format stream request: it calls Anthropic with stream:true and
// converts the Anthropic events to OpenAI chunks (ending with a usage-only chunk).
func (a *Adapter) ChatStream(ctx context.Context, call providers.ChatCall) (providers.ChatStream, error) {
	def := fallbackMaxToken
	if call.MaxOutputTokens > 0 {
		def = min(call.MaxOutputTokens, defaultMaxCap)
	}
	body, err := ant.FromChatRequest(call.Req, def)
	if err != nil {
		return nil, err
	}
	if call.PromptCache {
		ant.MarkSystemCacheable(body)
	}
	body["model"] = call.Route.ProviderModelID
	body["stream"] = true
	raw, _ := json.Marshal(body)
	resp, perr := a.do(ctx, call.Cred, raw, nil, call.RequestID, true)
	if perr != nil {
		return nil, perr
	}
	return &chunkStream{ctx: ctx, body: resp.Body, r: sse.NewReader(resp.Body), conv: ant.NewEventToChunks(time.Now().Unix())}, nil
}

type chunkStream struct {
	ctx     context.Context
	body    io.ReadCloser
	r       *sse.Reader
	conv    *ant.EventToChunks
	pending []ant.Chunk
	done    bool
}

func (s *chunkStream) Close() error { return s.body.Close() }

func (s *chunkStream) Next() (*providers.StreamChunk, error) {
	for len(s.pending) == 0 {
		if s.done {
			return nil, io.EOF
		}
		ev, err := s.r.Next()
		if err != nil {
			s.done = true
			if err == io.EOF {
				return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly"}
			}
			return nil, providers.TransportError(s.ctx, "anthropic", err)
		}
		chunks, err := s.conv.Feed(ev.Name, ev.Data)
		if err != nil {
			s.done = true
			return nil, streamError(err)
		}
		s.pending = chunks
		if s.conv.Done() {
			s.done = true // deliver what is pending (the usage chunk), then EOF
		}
	}
	c := s.pending[0]
	s.pending = s.pending[1:]
	return &providers.StreamChunk{Data: c.Data, Usage: c.Usage, UsageOnly: c.UsageOnly}, nil
}

// streamError classifies an Anthropic in-stream error event.
func streamError(err error) *providers.Error {
	if se, ok := err.(*ant.StreamError); ok {
		kind := providers.KindServer // api_error, overloaded_error, ...
		if se.Type == "rate_limit_error" {
			kind = providers.KindRateLimit
		}
		return &providers.Error{Provider: "anthropic", Kind: kind, Message: se.Message, Code: se.Type}
	}
	return &providers.Error{Provider: "anthropic", Kind: providers.KindServer, Message: err.Error(), Cause: err}
}

// MessagesStream serves an Anthropic-format stream natively: events pass through untouched,
// each tagged with its event name and the cumulative usage so far.
func (a *Adapter) MessagesStream(ctx context.Context, call providers.MessagesCall) (providers.ChatStream, error) {
	resp, perr := a.do(ctx, call.Cred, call.Req.Body(call.Route.ProviderModelID), call.Headers, call.RequestID, true)
	if perr != nil {
		return nil, perr
	}
	return &nativeStream{ctx: ctx, body: resp.Body, r: sse.NewReader(resp.Body), conv: ant.NewEventToChunks(0)}, nil
}

type nativeStream struct {
	ctx  context.Context
	body io.ReadCloser
	r    *sse.Reader
	conv *ant.EventToChunks // used only to track usage; its output chunks are discarded
	done bool
}

func (s *nativeStream) Close() error { return s.body.Close() }

func (s *nativeStream) Next() (*providers.StreamChunk, error) {
	if s.done {
		return nil, io.EOF
	}
	ev, err := s.r.Next()
	if err != nil {
		s.done = true
		if err == io.EOF {
			return nil, &providers.Error{Provider: "anthropic", Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly"}
		}
		return nil, providers.TransportError(s.ctx, "anthropic", err)
	}
	name := ev.Name
	var t struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(ev.Data, &t) == nil && t.Type != "" {
		name = t.Type
	}
	var usage *chat.Usage
	switch name {
	case "error":
		s.done = true
		_, ferr := s.conv.Feed("error", ev.Data)
		return nil, streamError(ferr)
	case "message_start", "message_delta":
		if _, ferr := s.conv.Feed(name, ev.Data); ferr == nil {
			u := s.conv.Usage()
			usage = &u
		}
	case "message_stop":
		s.done = true // deliver message_stop, then EOF
	}
	return &providers.StreamChunk{Event: name, Data: ev.Data, Usage: usage}, nil
}
