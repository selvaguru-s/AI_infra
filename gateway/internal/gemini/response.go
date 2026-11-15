package gemini

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// BlockedError: Gemini refused the PROMPT (promptFeedback.blockReason). The caller's request is at fault.
type BlockedError struct{ Reason string }

func (e *BlockedError) Error() string {
	return "prompt blocked by the provider's safety filters: " + e.Reason
}

type part struct {
	Text         string `json:"text"`
	Thought      bool   `json:"thought"`
	FunctionCall *struct {
		Name string          `json:"name"`
		Args json.RawMessage `json:"args"`
	} `json:"functionCall"`
}

type usageMeta struct {
	Prompt   int `json:"promptTokenCount"`
	Cached   int `json:"cachedContentTokenCount"`
	Output   int `json:"candidatesTokenCount"`
	Thoughts int `json:"thoughtsTokenCount"`
	Total    int `json:"totalTokenCount"`
}

type genResponse struct {
	Candidates []struct {
		Content struct {
			Parts []part `json:"parts"`
		} `json:"content"`
		FinishReason string `json:"finishReason"`
	} `json:"candidates"`
	PromptFeedback struct {
		BlockReason string `json:"blockReason"`
	} `json:"promptFeedback"`
	UsageMetadata *usageMeta `json:"usageMetadata"`
	ModelVersion  string     `json:"modelVersion"`
	ResponseID    string     `json:"responseId"`
}

var finishMap = map[string]string{
	"STOP": "stop", "MAX_TOKENS": "length",
	"SAFETY": "content_filter", "RECITATION": "content_filter", "BLOCKLIST": "content_filter",
	"PROHIBITED_CONTENT": "content_filter", "SPII": "content_filter", "IMAGE_SAFETY": "content_filter",
}

func finish(reason string, hasTool bool) string {
	if hasTool && (reason == "STOP" || reason == "") {
		return "tool_calls"
	}
	if f, ok := finishMap[reason]; ok {
		return f
	}
	return "stop"
}

// normalize converts Gemini usage to the canonical meaning. Thinking tokens are billed as output.
func (u usageMeta) usage() chat.Usage {
	c := u.Output + u.Thoughts
	return chat.Usage{PromptTokens: u.Prompt, CompletionTokens: c, TotalTokens: u.Prompt + c, CachedTokens: u.Cached}
}

func toolCall(index int, p part) map[string]any {
	args := strings.TrimSpace(string(p.FunctionCall.Args))
	if args == "" || args == "null" {
		args = "{}"
	}
	return map[string]any{"index": index, "id": newCallID(), "type": "function",
		"function": map[string]any{"name": p.FunctionCall.Name, "arguments": args}}
}

// ToChatResponse converts a generateContent response to an OpenAI chat.completion body.
func ToChatResponse(body []byte, now time.Time) ([]byte, chat.Usage, string, error) {
	var r genResponse
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, chat.Usage{}, "", err
	}
	if len(r.Candidates) == 0 && r.PromptFeedback.BlockReason != "" {
		return nil, chat.Usage{}, "", &BlockedError{Reason: r.PromptFeedback.BlockReason}
	}
	if r.UsageMetadata == nil {
		return nil, chat.Usage{}, "", errNoUsage
	}
	usage := r.UsageMetadata.usage()
	var texts []string
	var calls []any
	reason := ""
	if len(r.Candidates) > 0 {
		c := r.Candidates[0]
		reason = c.FinishReason
		for _, p := range c.Content.Parts {
			switch {
			case p.Thought:
			case p.FunctionCall != nil:
				tc := toolCall(len(calls), p)
				delete(tc, "index") // only streamed deltas carry an index
				calls = append(calls, tc)
			case p.Text != "":
				texts = append(texts, p.Text)
			}
		}
	}
	msg := map[string]any{"role": "assistant", "content": nil}
	if len(texts) > 0 {
		msg["content"] = strings.Join(texts, "")
	}
	if len(calls) > 0 {
		msg["tool_calls"] = calls
	}
	id := r.ResponseID
	if id == "" {
		id = newCallID()[5:]
	}
	out, err := json.Marshal(map[string]any{
		"id": "chatcmpl-" + id, "object": "chat.completion", "created": now.Unix(), "model": r.ModelVersion,
		"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": finish(reason, len(calls) > 0)}},
		"usage": map[string]any{"prompt_tokens": usage.PromptTokens, "completion_tokens": usage.CompletionTokens,
			"total_tokens": usage.TotalTokens, "prompt_tokens_details": map[string]any{"cached_tokens": usage.CachedTokens}},
	})
	return out, usage, r.ModelVersion, err
}

type errString string

func (e errString) Error() string { return string(e) }

const errNoUsage = errString("response has no usageMetadata")

// Chunk is one OpenAI chat.completion.chunk produced from Gemini stream events.
type Chunk struct {
	Data      []byte
	Usage     *chat.Usage
	UsageOnly bool
}

// ChunkConverter turns Gemini streamGenerateContent events (each a partial GenerateContentResponse)
// into OpenAI chunks. Gemini sends a function call whole in one event, so tool calls are emitted
// complete. The stream has no terminator: Finish() is called at EOF.
type ChunkConverter struct {
	created   int64
	id, model string
	started   bool
	toolIdx   int
	sawFinish bool
	usage     *usageMeta
}

func NewChunkConverter(created int64) *ChunkConverter { return &ChunkConverter{created: created} }

// SawFinish reports whether a candidate has reported a finishReason (the stream completed).
func (c *ChunkConverter) SawFinish() bool { return c.sawFinish }

func (c *ChunkConverter) chunk(delta map[string]any, fin any) Chunk {
	b, _ := json.Marshal(map[string]any{"id": c.id, "object": "chat.completion.chunk", "created": c.created, "model": c.model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": fin}}})
	return Chunk{Data: b}
}

func (c *ChunkConverter) Feed(data []byte) ([]Chunk, error) {
	var r genResponse
	if err := json.Unmarshal(data, &r); err != nil {
		return nil, err
	}
	if len(r.Candidates) == 0 && r.PromptFeedback.BlockReason != "" {
		return nil, &BlockedError{Reason: r.PromptFeedback.BlockReason}
	}
	var out []Chunk
	if !c.started {
		c.started = true
		c.id = "chatcmpl-" + r.ResponseID
		if r.ResponseID == "" {
			c.id = "chatcmpl-" + newCallID()[5:]
		}
		out = append(out, c.chunk(map[string]any{"role": "assistant", "content": ""}, nil))
	}
	if r.ModelVersion != "" {
		c.model = r.ModelVersion
	}
	if r.UsageMetadata != nil {
		c.usage = r.UsageMetadata // cumulative
	}
	if len(r.Candidates) > 0 {
		cand := r.Candidates[0]
		hasTool := false
		for _, p := range cand.Content.Parts {
			switch {
			case p.Thought:
			case p.FunctionCall != nil:
				hasTool = true
				out = append(out, c.chunk(map[string]any{"tool_calls": []any{toolCall(c.toolIdx, p)}}, nil))
				c.toolIdx++
			case p.Text != "":
				out = append(out, c.chunk(map[string]any{"content": p.Text}, nil))
			}
		}
		if cand.FinishReason != "" {
			c.sawFinish = true
			out = append(out, c.chunk(map[string]any{}, finish(cand.FinishReason, hasTool || c.toolIdx > 0)))
		}
	}
	return out, nil
}

// Finish returns the closing usage-only chunk (nil if the provider reported no usage).
func (c *ChunkConverter) Finish() *Chunk {
	if c.usage == nil {
		return nil
	}
	u := c.usage.usage()
	b, _ := json.Marshal(map[string]any{"id": c.id, "object": "chat.completion.chunk", "created": c.created, "model": c.model, "choices": []any{},
		"usage": map[string]any{"prompt_tokens": u.PromptTokens, "completion_tokens": u.CompletionTokens,
			"total_tokens": u.TotalTokens, "prompt_tokens_details": map[string]any{"cached_tokens": u.CachedTokens}}})
	return &Chunk{Data: b, Usage: &u, UsageOnly: true}
}

// Usage returns the usage seen so far (nil before any usageMetadata).
func (c *ChunkConverter) Usage() *chat.Usage {
	if c.usage == nil {
		return nil
	}
	u := c.usage.usage()
	return &u
}
