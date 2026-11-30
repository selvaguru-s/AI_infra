package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/sse"
)

// ChatStream opens a streaming completion. Non-200 answers become errors here, before any bytes
// reach the caller, so the handler can still send a normal HTTP error (or fail over).
func (a *Adapter) ChatStream(ctx context.Context, call providers.ChatCall) (providers.ChatStream, error) {
	st, err := a.chatStreamOnce(ctx, call, nil)
	if err != nil && needsEffortNone(err, call) { // see needsEffortNone in openai.go: the refusal comes before any bytes are sent
		return a.chatStreamOnce(ctx, call, effortNone)
	}
	return st, err
}

func (a *Adapter) chatStreamOnce(ctx context.Context, call providers.ChatCall, extra map[string]json.RawMessage) (providers.ChatStream, error) {
	req, err := a.newRequestWith(ctx, call, true, extra)
	if err != nil {
		return nil, err
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, a.transportError(ctx, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		return nil, a.statusError(resp, body)
	}
	return &stream{name: a.name, ctx: ctx, body: resp.Body, r: sse.NewReader(resp.Body)}, nil
}

type stream struct {
	name      string
	ctx       context.Context
	body      io.ReadCloser
	r         *sse.Reader
	sawFinish bool // a choice reported a finish_reason, so the stream completed even without [DONE]
	done      bool
}

func (s *stream) Close() error { return s.body.Close() }

// Next returns the next event payload, io.EOF at a normal end, or a *providers.Error.
func (s *stream) Next() (*providers.StreamChunk, error) {
	for {
		c, err := s.next()
		if err != errSkipChunk {
			return c, err
		}
	}
}

// errSkipChunk: the event carried nothing for the caller (see isFilterOnlyChunk); read the next one.
var errSkipChunk = errors.New("skip chunk")

func (s *stream) next() (*providers.StreamChunk, error) {
	if s.done {
		return nil, io.EOF
	}
	ev, err := s.r.Next()
	if err != nil {
		if err == io.EOF { // connection closed without [DONE]
			s.done = true
			if s.sawFinish {
				return nil, io.EOF // some compatible providers omit [DONE]; the answer was complete
			}
			return nil, &providers.Error{Provider: s.name, Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly"}
		}
		return nil, providers.TransportError(s.ctx, s.name, err)
	}
	data := ev.Data
	if bytes.Equal(data, []byte("[DONE]")) {
		s.done = true
		return nil, io.EOF
	}
	if bytes.Contains(data, []byte(`"error"`)) { // provider reported a failure inside the stream
		// OpenAI sends {"error":{...}}; OpenRouter sends a normal chunk that also carries an "error" key
		if code, msg, isErr := chat.BodyError(data); isErr {
			s.done = true
			if msg == "" {
				msg = "upstream reported an error mid-stream"
			}
			e := providers.NewStatusError(s.name, code, "", msg, "")
			if e.Kind == providers.KindBadRequest { // a failure mid-stream is never the caller's request
				e.Kind = providers.KindServer
			}
			return nil, e
		}
	}
	if bytes.Contains(data, []byte(`"finish_reason":"error"`)) {
		s.done = true
		return nil, &providers.Error{Provider: s.name, Kind: providers.KindServer, Message: "upstream ended the stream with finish_reason=error"}
	}

	providers.NoteFilterBody(s.ctx, data)
	if bytes.Contains(data, []byte(`"prompt_filter_results"`)) && isFilterOnlyChunk(data) {
		// Azure opens every stream with a chunk that has EMPTY choices and only prompt_filter_results. OpenAI never sends
		// one, and clients that read chunk.choices[0] crash on it, so it is dropped: callers see an OpenAI-shaped stream.
		return nil, errSkipChunk
	}
	c := &providers.StreamChunk{Data: data}
	if bytes.Contains(data, []byte(`"finish_reason":"`)) {
		s.sawFinish = true
	}
	if bytes.Contains(data, []byte(`"usage"`)) { // present as null on every chunk when include_usage is on
		if u, err := chat.ParseUsage(data); err == nil {
			var p struct {
				Choices []json.RawMessage `json:"choices"`
			}
			_ = json.Unmarshal(data, &p)
			c.Usage = &u
			c.UsageOnly = len(p.Choices) == 0
		}
	}
	return c, nil
}

// isFilterOnlyChunk: no choices and no usage (Azure's leading prompt_filter_results chunk).
func isFilterOnlyChunk(data []byte) bool {
	var p struct {
		Choices []json.RawMessage `json:"choices"`
		Usage   json.RawMessage   `json:"usage"`
	}
	if json.Unmarshal(data, &p) != nil {
		return false
	}
	return len(p.Choices) == 0 && (len(p.Usage) == 0 || string(p.Usage) == "null")
}
