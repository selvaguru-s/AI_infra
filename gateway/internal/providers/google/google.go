// Package google is the adapter for the Gemini API (generativelanguage.googleapis.com).
package google

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/gemini"
	"github.com/selva/ai-gateway/gateway/internal/providers"
	"github.com/selva/ai-gateway/gateway/internal/sse"
)

const (
	defaultBaseURL = "https://generativelanguage.googleapis.com"
	maxRespBytes   = 32 << 20
)

type Adapter struct{ hc *http.Client }

func New() *Adapter { return &Adapter{hc: providers.NewHTTPClient()} }

func (a *Adapter) Name() string            { return "google" }
func (a *Adapter) SupportsStreaming() bool { return true }

func (a *Adapter) request(ctx context.Context, call providers.ChatCall, stream bool) (*http.Response, *providers.Error) {
	body, err := gemini.FromChatRequest(call.Req)
	if err != nil {
		return nil, &providers.Error{Provider: "google", Kind: providers.KindBadRequest, Status: 400, Message: err.Error(), Cause: err}
	}
	raw, _ := json.Marshal(body)

	base := strings.TrimRight(call.Cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	u := base + "/v1beta/models/" + url.PathEscape(call.Route.ProviderModelID)
	if stream {
		u += ":streamGenerateContent?alt=sse"
	} else {
		u += ":generateContent"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(raw))
	if err != nil {
		return nil, &providers.Error{Provider: "google", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("x-goog-api-key", call.Cred.APIKey) // header, not ?key=, so keys never land in URLs or logs
	req.Header.Set("Content-Type", "application/json")
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	}
	if call.RequestID != "" {
		req.Header.Set("X-Client-Request-Id", call.RequestID)
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, providers.TransportError(ctx, "google", err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, statusError(resp.StatusCode, resp.Header.Get("Retry-After"), b)
	}
	return resp, nil
}

// statusError classifies a Gemini HTTP error. Gemini reports an invalid/expired API key as HTTP 400
// (INVALID_ARGUMENT / API_KEY_INVALID): that is OUR credential failing, not a bad caller request.
func statusError(status int, retryAfter string, body []byte) *providers.Error {
	var e struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Status  string `json:"status"`
			Details []struct {
				Reason     string `json:"reason"`
				RetryDelay string `json:"retryDelay"`
			} `json:"details"`
		} `json:"error"`
	}
	_ = json.Unmarshal(body, &e)
	msg := e.Error.Message
	effective := status
	if status == 400 && (strings.Contains(msg, "API key not valid") || strings.Contains(msg, "API key expired") || hasReason(e.Error.Details, "API_KEY_INVALID")) {
		effective = 401
	}
	if retryAfter == "" {
		for _, d := range e.Error.Details {
			if d.RetryDelay != "" { // "28s" or "28.5s"
				if dur, err := time.ParseDuration(d.RetryDelay); err == nil {
					retryAfter = strconv.Itoa(int(dur.Round(time.Second).Seconds()))
				}
			}
		}
	}
	pe := providers.NewStatusError("google", effective, retryAfter, msg, e.Error.Status)
	pe.Status = status
	return pe
}

func hasReason(ds []struct {
	Reason     string `json:"reason"`
	RetryDelay string `json:"retryDelay"`
}, r string) bool {
	for _, d := range ds {
		if d.Reason == r {
			return true
		}
	}
	return false
}

// asProviderError turns translation errors into the right class.
func asProviderError(err error) error {
	var be *gemini.BlockedError
	if errors.As(err, &be) {
		return &chat.RequestError{Msg: be.Error()} // the caller's prompt was refused: a 400
	}
	return &providers.Error{Provider: "google", Kind: providers.KindServer, Status: 200,
		Message: "provider returned an unreadable response: " + err.Error(), Cause: err}
}

func (a *Adapter) Chat(ctx context.Context, call providers.ChatCall) (*providers.ChatResult, error) {
	resp, perr := a.request(ctx, call, false)
	if perr != nil {
		if perr.Kind == providers.KindBadRequest && perr.Cause != nil { // our own translation refused the request
			var re *chat.RequestError
			if errors.As(perr.Cause, &re) {
				return nil, re
			}
		}
		return nil, perr
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return nil, providers.TransportError(ctx, "google", err)
	}
	out, usage, _, err := gemini.ToChatResponse(body, time.Now())
	if err != nil {
		return nil, asProviderError(err)
	}
	return &providers.ChatResult{Body: out, Usage: usage, ProviderRequestID: resp.Header.Get("x-goog-request-id")}, nil
}

func (a *Adapter) ChatStream(ctx context.Context, call providers.ChatCall) (providers.ChatStream, error) {
	resp, perr := a.request(ctx, call, true)
	if perr != nil {
		if perr.Kind == providers.KindBadRequest && perr.Cause != nil {
			var re *chat.RequestError
			if errors.As(perr.Cause, &re) {
				return nil, re
			}
		}
		return nil, perr
	}
	return &stream{ctx: ctx, body: resp.Body, r: sse.NewReader(resp.Body), conv: gemini.NewChunkConverter(time.Now().Unix())}, nil
}

type stream struct {
	ctx     context.Context
	body    io.ReadCloser
	r       *sse.Reader
	conv    *gemini.ChunkConverter
	pending []gemini.Chunk
	done    bool
}

func (s *stream) Close() error { return s.body.Close() }

func (s *stream) Next() (*providers.StreamChunk, error) {
	for len(s.pending) == 0 {
		if s.done {
			return nil, io.EOF
		}
		ev, err := s.r.Next()
		if err != nil {
			s.done = true
			if err != io.EOF {
				return nil, providers.TransportError(s.ctx, "google", err)
			}
			// Gemini streams have no terminator: a clean end is one that carried a finishReason
			if !s.conv.SawFinish() {
				return nil, &providers.Error{Provider: "google", Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly"}
			}
			if last := s.conv.Finish(); last != nil {
				s.pending = []gemini.Chunk{*last}
				continue
			}
			return nil, io.EOF
		}
		if bytes.HasPrefix(bytes.TrimSpace(ev.Data), []byte(`{"error"`)) { // error delivered inside the stream
			s.done = true
			var e struct {
				Error struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
					Status  string `json:"status"`
				} `json:"error"`
			}
			_ = json.Unmarshal(ev.Data, &e)
			return nil, providers.NewStatusError("google", e.Error.Code, "", e.Error.Message, e.Error.Status)
		}
		chunks, err := s.conv.Feed(ev.Data)
		if err != nil {
			s.done = true
			return nil, asProviderError(err)
		}
		s.pending = chunks
	}
	c := s.pending[0]
	s.pending = s.pending[1:]
	return &providers.StreamChunk{Data: c.Data, Usage: c.Usage, UsageOnly: c.UsageOnly}, nil
}

// ValidateKey checks a key with a free "list models" call. Gemini reports a bad key as HTTP 400
// API_KEY_INVALID, which statusError turns into an auth failure.
func (a *Adapter) ValidateKey(ctx context.Context, cred providers.Credential) error {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		base = defaultBaseURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/v1beta/models?pageSize=1", nil)
	if err != nil {
		return &providers.Error{Provider: "google", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("x-goog-api-key", cred.APIKey)
	resp, err := a.hc.Do(req)
	if err != nil {
		return providers.TransportError(ctx, "google", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return statusError(resp.StatusCode, resp.Header.Get("Retry-After"), body)
	}
	return nil
}
