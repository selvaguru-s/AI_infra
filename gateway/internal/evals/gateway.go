package evals

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/systemkey"
)

// HTTPGateway calls POST /v1/chat/completions on the gateway. Traffic is sent as the project's eval key with Cache-Control: no-store
// (an evaluation must measure the model, not the cache) and the tag eval_run=<id>, so every call is in the request log.
type HTTPGateway struct {
	BaseURL string // e.g. http://localhost:8086
	HC      *http.Client
	// Retries is how many times a transient failure (429, 5xx, network) is retried (default 2), with Backoff growing from 1 s.
	Retries int
	Backoff time.Duration
	// Temperature, when set, is sent with every request (the judge uses 0 so the same answer gets the same score).
	Temperature *float64
	// TagKey is the request-log tag that names the owner of the traffic (default "eval_run"; quality monitors use "monitor").
	TagKey string
}

func (g *HTTPGateway) Chat(ctx context.Context, secret, runID, model string, messages json.RawMessage, maxTokens int) Reply {
	retries := g.Retries
	if retries <= 0 {
		retries = 2
	}
	backoff := g.Backoff
	if backoff <= 0 {
		backoff = time.Second
	}
	var last Reply
	for attempt := 0; attempt <= retries; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return Reply{Err: ctx.Err().Error()}
			case <-time.After(backoff << (attempt - 1)):
			}
		}
		last = g.once(ctx, secret, runID, model, messages, maxTokens)
		if last.Err == "" || last.Fatal || !(last.Status == 0 || last.Status == 429 || last.Status >= 500) {
			return last
		}
	}
	return last
}

func (g *HTTPGateway) once(ctx context.Context, secret, runID, model string, messages json.RawMessage, maxTokens int) Reply {
	payload := map[string]any{"model": model, "messages": messages, "max_tokens": maxTokens}
	if g.Temperature != nil {
		payload["temperature"] = *g.Temperature
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(g.BaseURL, "/")+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return Reply{Err: err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+secret)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Cache-Control", "no-store")
	tag := g.TagKey
	if tag == "" {
		tag = "eval_run"
	}
	req.Header.Set("x-gateway-tags", tag+"="+runID)
	hc := g.HC
	if hc == nil {
		hc = &http.Client{Timeout: 90 * time.Second}
	}
	t0 := time.Now()
	resp, err := hc.Do(req)
	if err != nil {
		return Reply{Err: "the gateway did not answer: " + err.Error()}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	rep := Reply{Status: resp.StatusCode, LatencyMS: int(time.Since(t0).Milliseconds()), RequestID: resp.Header.Get("x-request-id")}
	if resp.StatusCode/100 != 2 {
		var e struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &e)
		msg := e.Error.Message
		if msg == "" {
			msg = fmt.Sprintf("the gateway answered %d", resp.StatusCode)
		}
		rep.Err = fmt.Sprintf("%d: %s", resp.StatusCode, msg)
		rep.Fatal = resp.StatusCode == 401 || resp.StatusCode == 402 || resp.StatusCode == 403 // key, credit or budget: every further call would fail too
		return rep
	}
	var ok struct {
		Choices []struct {
			Message struct {
				Content   json.RawMessage `json:"content"`
				ToolCalls []struct {
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			Prompt     int `json:"prompt_tokens"`
			Completion int `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &ok); err != nil || len(ok.Choices) == 0 {
		rep.Err = "the gateway returned an unreadable answer"
		return rep
	}
	rep.PromptTokens, rep.CompletionTokens = ok.Usage.Prompt, ok.Usage.Completion
	rep.CostUSD, _ = strconv.ParseFloat(resp.Header.Get("x-gateway-cost-usd"), 64)
	m := ok.Choices[0].Message
	var text string
	if json.Unmarshal(m.Content, &text) != nil {
		text = ""
	}
	if text == "" && len(m.ToolCalls) > 0 { // tools are never executed: the first reply is judged as it is
		var parts []string
		for _, tc := range m.ToolCalls {
			parts = append(parts, fmt.Sprintf("[tool call] %s(%s)", tc.Function.Name, tc.Function.Arguments))
		}
		text = strings.Join(parts, "\n")
	}
	rep.Answer = text
	return rep
}

// KeyProvider derives the project's eval key (module 3.1a) and makes sure its row exists.
type KeyProvider struct {
	URL, ServiceKey string
	HC              *http.Client
	Purpose         string // system key purpose (default "eval"; quality monitors use "monitor")
}

func (k *KeyProvider) Secret(ctx context.Context, orgID, projectID string) (string, error) {
	hc := k.HC
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	rpc := func(ctx context.Context, fn string, payload any) (int, []byte, error) {
		b, _ := json.Marshal(payload)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(k.URL, "/")+"/rest/v1/rpc/"+fn, bytes.NewReader(b))
		if err != nil {
			return 0, nil, err
		}
		req.Header.Set("apikey", k.ServiceKey)
		req.Header.Set("Authorization", "Bearer "+k.ServiceKey)
		req.Header.Set("Content-Type", "application/json")
		resp, err := hc.Do(req)
		if err != nil {
			return 0, nil, err
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return resp.StatusCode, raw, nil
	}
	purpose := k.Purpose
	if purpose == "" {
		purpose = systemkey.Eval
	}
	return systemkey.Ensure(ctx, rpc, k.ServiceKey, purpose, orgID, projectID)
}
