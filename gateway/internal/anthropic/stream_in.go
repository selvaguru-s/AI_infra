package anthropic

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// Chunk is one OpenAI chat.completion.chunk produced from Anthropic stream events.
type Chunk struct {
	Data      []byte
	Usage     *chat.Usage // set on the final usage-only chunk
	UsageOnly bool
}

// StreamError is an Anthropic `error` event received inside a stream.
type StreamError struct{ Type, Message string }

func (e *StreamError) Error() string { return e.Type + ": " + e.Message }

// EventToChunks converts Anthropic Messages stream events into OpenAI chunks, statefully.
// Feed one event at a time; it returns zero or more chunks. After message_stop, Done() is true.
type EventToChunks struct {
	created                      int64
	id, model                    string
	usage                        chat.Usage
	input, cacheRead, cacheWrite int
	output                       int
	toolIndex                    int         // next OpenAI tool_calls index
	blockTool                    map[int]int // Anthropic content block index -> OpenAI tool_calls index
	done                         bool
}

func NewEventToChunks(created int64) *EventToChunks {
	return &EventToChunks{created: created, blockTool: map[int]int{}}
}

func (c *EventToChunks) Done() bool { return c.done }

// Usage returns the usage accumulated so far, in canonical (OpenAI) meaning.
func (c *EventToChunks) Usage() chat.Usage {
	p := c.input + c.cacheRead + c.cacheWrite
	return chat.Usage{PromptTokens: p, CompletionTokens: c.output, TotalTokens: p + c.output,
		CachedTokens: c.cacheRead, CacheCreationTokens: c.cacheWrite}
}

func (c *EventToChunks) chunk(delta map[string]any, finish any) Chunk {
	b, _ := json.Marshal(map[string]any{
		"id": c.id, "object": "chat.completion.chunk", "created": c.created, "model": c.model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}},
	})
	return Chunk{Data: b}
}

func (c *EventToChunks) Feed(name string, data []byte) ([]Chunk, error) {
	var ev struct {
		Type    string `json:"type"`
		Index   int    `json:"index"`
		Message struct {
			ID    string `json:"id"`
			Model string `json:"model"`
			Usage struct {
				Input, Output, CacheRead, CacheCreation int
			} `json:"-"`
		} `json:"message"`
		ContentBlock struct {
			Type string `json:"type"`
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"content_block"`
		Delta struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			PartialJSON string `json:"partial_json"`
			StopReason  string `json:"stop_reason"`
		} `json:"delta"`
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(data, &ev); err != nil {
		return nil, fmt.Errorf("bad anthropic stream event: %w", err)
	}
	if ev.Type == "" {
		ev.Type = name
	}
	switch ev.Type {
	case "message_start":
		var m struct {
			Message struct {
				Usage struct {
					Input         int `json:"input_tokens"`
					Output        int `json:"output_tokens"`
					CacheRead     int `json:"cache_read_input_tokens"`
					CacheCreation int `json:"cache_creation_input_tokens"`
				} `json:"usage"`
			} `json:"message"`
		}
		_ = json.Unmarshal(data, &m)
		u := m.Message.Usage
		c.input, c.output, c.cacheRead, c.cacheWrite = u.Input, u.Output, u.CacheRead, u.CacheCreation
		c.id = "chatcmpl-" + strings.TrimPrefix(ev.Message.ID, "msg_")
		c.model = ev.Message.Model
		return []Chunk{c.chunk(map[string]any{"role": "assistant", "content": ""}, nil)}, nil

	case "content_block_start":
		if ev.ContentBlock.Type == "tool_use" {
			idx := c.toolIndex
			c.toolIndex++
			c.blockTool[ev.Index] = idx
			return []Chunk{c.chunk(map[string]any{"tool_calls": []any{map[string]any{
				"index": idx, "id": ev.ContentBlock.ID, "type": "function",
				"function": map[string]any{"name": ev.ContentBlock.Name, "arguments": ""}}}}, nil)}, nil
		}
		return nil, nil

	case "content_block_delta":
		switch ev.Delta.Type {
		case "text_delta":
			if ev.Delta.Text == "" {
				return nil, nil
			}
			return []Chunk{c.chunk(map[string]any{"content": ev.Delta.Text}, nil)}, nil
		case "input_json_delta":
			idx, ok := c.blockTool[ev.Index]
			if !ok || ev.Delta.PartialJSON == "" {
				return nil, nil
			}
			return []Chunk{c.chunk(map[string]any{"tool_calls": []any{map[string]any{
				"index": idx, "function": map[string]any{"arguments": ev.Delta.PartialJSON}}}}, nil)}, nil
		}
		return nil, nil // thinking_delta, signature_delta, citations: no OpenAI equivalent

	case "message_delta":
		var m struct {
			Usage struct {
				Output        *int `json:"output_tokens"`
				Input         *int `json:"input_tokens"`
				CacheRead     *int `json:"cache_read_input_tokens"`
				CacheCreation *int `json:"cache_creation_input_tokens"`
			} `json:"usage"`
		}
		_ = json.Unmarshal(data, &m)
		if m.Usage.Output != nil {
			c.output = *m.Usage.Output // cumulative
		}
		if m.Usage.Input != nil {
			c.input = *m.Usage.Input
		}
		if m.Usage.CacheRead != nil {
			c.cacheRead = *m.Usage.CacheRead
		}
		if m.Usage.CacheCreation != nil {
			c.cacheWrite = *m.Usage.CacheCreation
		}
		finish := stopToFinish[ev.Delta.StopReason]
		if finish == "" {
			finish = "stop"
		}
		return []Chunk{c.chunk(map[string]any{}, finish)}, nil

	case "message_stop":
		c.done = true
		u := c.Usage()
		b, _ := json.Marshal(map[string]any{
			"id": c.id, "object": "chat.completion.chunk", "created": c.created, "model": c.model, "choices": []any{},
			"usage": map[string]any{"prompt_tokens": u.PromptTokens, "completion_tokens": u.CompletionTokens,
				"total_tokens": u.TotalTokens, "prompt_tokens_details": map[string]any{"cached_tokens": u.CachedTokens}},
		})
		return []Chunk{{Data: b, Usage: &u, UsageOnly: true}}, nil

	case "error":
		return nil, &StreamError{Type: ev.Error.Type, Message: ev.Error.Message}
	}
	return nil, nil // ping and unknown future events
}
