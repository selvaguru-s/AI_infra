// Package bedrock is the adapter for Amazon Bedrock (Converse API, bearer-token "Bedrock API key" auth).
// Chat uses /converse (module 1.21a); ChatStream uses /converse-stream, whose frames use the AWS binary
// event-stream framing (module 1.21b, decoder in internal/bedrock).
package bedrock

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	fmtbr "github.com/selva/ai-gateway/gateway/internal/bedrock"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const maxRespBytes = 32 << 20

// regionRE keeps a bad region from steering the request to another host: the endpoint is built from it.
var regionRE = regexp.MustCompile(`^[a-z]{2,3}(-[a-z]+)+-[0-9]{1,2}$`)

// ValidRegion reports whether s looks like an AWS region name ("us-east-1", "eu-central-1", "ap-southeast-2").
func ValidRegion(s string) bool { return regionRE.MatchString(s) }

type Adapter struct{ hc *http.Client }

func New() *Adapter { return &Adapter{hc: providers.NewHTTPClient()} }

func (a *Adapter) Name() string            { return "bedrock" }
func (a *Adapter) SupportsStreaming() bool { return true }

// baseURL is the credential's override (mock servers) or the regional runtime endpoint.
func baseURL(c providers.Credential) (string, *providers.Error) {
	if b := strings.TrimRight(c.BaseURL, "/"); b != "" {
		return b, nil
	}
	if !regionRE.MatchString(c.Region) {
		return "", &providers.Error{Provider: "bedrock", Kind: providers.KindAuth, Status: 401, Message: "no valid AWS region is configured for Bedrock"}
	}
	return "https://bedrock-runtime." + c.Region + ".amazonaws.com", nil
}

// echoModel is the model name the response carries: the one the caller asked for (the gateway's public name), never the internal
// Bedrock id or inference-profile ARN, which says nothing to the caller and can include an AWS account id.
func echoModel(call providers.ChatCall) string {
	if call.Req != nil && call.Req.Model != "" {
		return call.Req.Model
	}
	return call.Route.ProviderModelID
}

// modelPath escapes a model id for the URL path. Ids and inference profiles contain ':' ("...-v1:0") and ARNs
// contain '/': both must be percent-encoded.
func modelPath(id string) string {
	return strings.ReplaceAll(url.PathEscape(id), ":", "%3A")
}

// send builds and sends one Converse call. op is "converse" or "converse-stream". A non-200 answer is returned as an error;
// on success the caller owns resp.Body.
func (a *Adapter) send(ctx context.Context, call providers.ChatCall, op string) (*http.Response, error) {
	body, err := fmtbr.FromChatRequest(call.Req)
	if err != nil {
		var re *chat.RequestError
		if errors.As(err, &re) {
			return nil, re
		}
		return nil, &providers.Error{Provider: "bedrock", Kind: providers.KindBadRequest, Status: 400, Message: err.Error(), Cause: err}
	}
	raw, _ := json.Marshal(body)
	base, perr := baseURL(call.Cred)
	if perr != nil {
		return nil, perr
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/model/"+modelPath(call.Route.ProviderModelID)+"/"+op, bytes.NewReader(raw))
	if err != nil {
		return nil, &providers.Error{Provider: "bedrock", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("Authorization", "Bearer "+call.Cred.APIKey)
	req.Header.Set("Content-Type", "application/json")
	if op == "converse-stream" {
		req.Header.Set("Accept", "application/vnd.amazon.eventstream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, providers.TransportError(ctx, "bedrock", err)
	}
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, statusError(resp.StatusCode, resp.Header, b)
	}
	return resp, nil
}

func (a *Adapter) Chat(ctx context.Context, call providers.ChatCall) (*providers.ChatResult, error) {
	resp, err := a.send(ctx, call, "converse")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return nil, providers.TransportError(ctx, "bedrock", err)
	}
	rid := resp.Header.Get("x-amzn-RequestId")
	out, usage, err := fmtbr.ToChatResponse(b, time.Now(), rid, echoModel(call))
	if err != nil {
		return nil, &providers.Error{Provider: "bedrock", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable response: " + err.Error(), Cause: err}
	}
	return &providers.ChatResult{Body: out, Usage: usage, ProviderRequestID: rid}, nil
}

func (a *Adapter) ChatStream(ctx context.Context, call providers.ChatCall) (providers.ChatStream, error) {
	resp, err := a.send(ctx, call, "converse-stream")
	if err != nil {
		return nil, err
	}
	rid := resp.Header.Get("x-amzn-RequestId")
	if rid == "" {
		rid = call.RequestID
	}
	return &stream{ctx: ctx, body: resp.Body, dec: fmtbr.NewDecoder(resp.Body), conv: fmtbr.NewStreamConverter(time.Now().Unix(), rid, echoModel(call))}, nil
}

type stream struct {
	ctx     context.Context
	body    io.ReadCloser
	dec     *fmtbr.Decoder
	conv    *fmtbr.StreamConverter
	pending []fmtbr.Chunk
	done    bool
	err     *providers.Error // once the stream failed it keeps failing: a retry must never look like a clean end
}

func (s *stream) Close() error { return s.body.Close() }

func (s *stream) fail(e *providers.Error) (*providers.StreamChunk, error) {
	s.done, s.err = true, e
	return nil, e
}

func (s *stream) Next() (*providers.StreamChunk, error) {
	for len(s.pending) == 0 {
		if s.done {
			if s.err != nil {
				return nil, s.err
			}
			return nil, io.EOF
		}
		msg, err := s.dec.Next()
		switch {
		case err == io.EOF:
			// a clean end between frames is only normal after messageStop: anything else is a cut stream
			s.done = true
			if !s.conv.SawFinish() {
				return s.fail(&providers.Error{Provider: "bedrock", Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly"})
			}
			if last := s.conv.Finish(); last != nil {
				s.pending = []fmtbr.Chunk{*last}
				continue
			}
			return nil, io.EOF
		case errors.Is(err, io.ErrUnexpectedEOF):
			return s.fail(&providers.Error{Provider: "bedrock", Kind: providers.KindNetwork, Message: "upstream stream ended unexpectedly", Cause: err})
		case errors.Is(err, fmtbr.ErrCorrupt):
			return s.fail(&providers.Error{Provider: "bedrock", Kind: providers.KindServer, Status: 200, Message: "provider sent a corrupt event stream: " + err.Error(), Cause: err})
		case err != nil:
			return s.fail(providers.TransportError(s.ctx, "bedrock", err))
		}
		switch msg.Headers[":message-type"] {
		case "exception":
			et := msg.Headers[":exception-type"]
			return s.fail(streamException(fmtbr.ExceptionStatus(et), et, msg.Payload))
		case "error":
			return s.fail(&providers.Error{Provider: "bedrock", Kind: providers.KindServer, Status: 502, Code: msg.Headers[":error-code"], Message: msg.Headers[":error-message"]})
		}
		chunks, err := s.conv.Feed(msg.Headers[":event-type"], msg.Payload)
		if err != nil {
			return s.fail(&providers.Error{Provider: "bedrock", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable stream event: " + err.Error(), Cause: err})
		}
		s.pending = chunks
	}
	c := s.pending[0]
	s.pending = s.pending[1:]
	return &providers.StreamChunk{Data: c.Data, Usage: c.Usage, UsageOnly: c.UsageOnly}, nil
}

func streamException(status int, typ string, payload []byte) *providers.Error {
	var e struct {
		Message string `json:"message"`
	}
	_ = json.Unmarshal(payload, &e)
	pe := providers.NewStatusError("bedrock", status, "", e.Message, typ)
	return pe
}

// statusError classifies a Bedrock error: HTTP status, an x-amzn-ErrorType header and a {"message": ...} body.
func statusError(status int, h http.Header, body []byte) *providers.Error {
	var e struct {
		Message  string `json:"message"`
		MessageC string `json:"Message"`
	}
	_ = json.Unmarshal(body, &e)
	msg := e.Message
	if msg == "" {
		msg = e.MessageC
	}
	code, _, _ := strings.Cut(h.Get("x-amzn-ErrorType"), ":")
	effective := status
	if status == 424 { // ModelErrorException: the model failed on its side, another route may work
		effective = 502
	}
	pe := providers.NewStatusError("bedrock", effective, h.Get("Retry-After"), msg, code)
	pe.Status = status
	return pe
}

// ValidateKey checks a Bedrock API key with the free ListFoundationModels call on the control-plane host
// (bedrock.<region>.amazonaws.com; the runtime host has no free call). A rejected key is HTTP 403 (AccessDenied / invalid token).
// ASSUMPTION (no AWS account to confirm): a key that may invoke models may also list them; one that cannot would be reported as rejected.
func (a *Adapter) ValidateKey(ctx context.Context, cred providers.Credential) error {
	base := strings.TrimRight(cred.BaseURL, "/")
	if base == "" {
		if !regionRE.MatchString(cred.Region) {
			return &providers.Error{Provider: "bedrock", Kind: providers.KindAuth, Status: 401, Message: "no valid AWS region is configured for Bedrock"}
		}
		base = "https://bedrock." + cred.Region + ".amazonaws.com"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/foundation-models?byOutputModality=TEXT", nil)
	if err != nil {
		return &providers.Error{Provider: "bedrock", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("Authorization", "Bearer "+cred.APIKey)
	req.Header.Set("Accept", "application/json")
	resp, err := a.hc.Do(req)
	if err != nil {
		return providers.TransportError(ctx, "bedrock", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return statusError(resp.StatusCode, resp.Header, b)
	}
	return nil
}
