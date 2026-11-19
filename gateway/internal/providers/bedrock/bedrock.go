// Package bedrock is the adapter for Amazon Bedrock (Converse API, bearer-token "Bedrock API key" auth).
// Module 1.21a: plain chat only. Streaming (converse-stream uses the AWS binary event-stream framing) is
// module 1.21b, until then SupportsStreaming() is false so the gateway never routes stream:true here.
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

type Adapter struct{ hc *http.Client }

func New() *Adapter { return &Adapter{hc: providers.NewHTTPClient()} }

func (a *Adapter) Name() string            { return "bedrock" }
func (a *Adapter) SupportsStreaming() bool { return false } // 1.21b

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

// modelPath escapes a model id for the URL path. Ids and inference profiles contain ':' ("...-v1:0") and ARNs
// contain '/': both must be percent-encoded.
func modelPath(id string) string {
	return strings.ReplaceAll(url.PathEscape(id), ":", "%3A")
}

func (a *Adapter) Chat(ctx context.Context, call providers.ChatCall) (*providers.ChatResult, error) {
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
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/model/"+modelPath(call.Route.ProviderModelID)+"/converse", bytes.NewReader(raw))
	if err != nil {
		return nil, &providers.Error{Provider: "bedrock", Kind: providers.KindNetwork, Message: err.Error(), Cause: err}
	}
	req.Header.Set("Authorization", "Bearer "+call.Cred.APIKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := a.hc.Do(req)
	if err != nil {
		return nil, providers.TransportError(ctx, "bedrock", err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return nil, providers.TransportError(ctx, "bedrock", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, statusError(resp.StatusCode, resp.Header, b)
	}
	rid := resp.Header.Get("x-amzn-RequestId")
	out, usage, err := fmtbr.ToChatResponse(b, time.Now(), rid, call.Route.ProviderModelID)
	if err != nil {
		return nil, &providers.Error{Provider: "bedrock", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable response: " + err.Error(), Cause: err}
	}
	return &providers.ChatResult{Body: out, Usage: usage, ProviderRequestID: rid}, nil
}

func (a *Adapter) ChatStream(context.Context, providers.ChatCall) (providers.ChatStream, error) {
	return nil, &providers.Error{Provider: "bedrock", Kind: providers.KindServer, Message: "streaming is not supported for this provider yet"}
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
