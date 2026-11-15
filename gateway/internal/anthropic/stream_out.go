package anthropic

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// Event is one Anthropic SSE event ready to be written (`event: Name` + `data: Data`).
type Event struct {
	Name string
	Data []byte
}

// ChunksToEvents converts an OpenAI chunk stream into Anthropic Messages stream events, so an
// Anthropic-format caller can stream from any OpenAI-shaped provider. Content blocks are emitted
// sequentially (text, then each tool call), which is how providers stream in practice.
//
// Limitation: OpenAI reports token usage only at the very end, so message_start carries zero
// input tokens; the real numbers arrive in message_delta (extra fields input_tokens /
// cache_* are included for clients that read them).
type ChunksToEvents struct {
	model     string
	started   bool
	open      string      // "", "text" or "tool"
	block     int         // index of the next/current content block
	toolBlock map[int]int // OpenAI tool_calls index -> Anthropic block index
	toolID    map[int]string
	stop      string
}

func NewChunksToEvents(model string) *ChunksToEvents {
	return &ChunksToEvents{model: model, toolBlock: map[int]int{}, toolID: map[int]string{}, stop: "end_turn"}
}

func ev(name string, v map[string]any) Event {
	v["type"] = name
	b, _ := json.Marshal(v)
	return Event{Name: name, Data: b}
}

func (t *ChunksToEvents) start(id string) []Event {
	t.started = true
	id = strings.TrimPrefix(id, "chatcmpl-")
	if id == "" {
		id = "gw"
	}
	return []Event{ev("message_start", map[string]any{"message": map[string]any{
		"id": "msg_" + id, "type": "message", "role": "assistant", "model": t.model, "content": []any{},
		"stop_reason": nil, "stop_sequence": nil, "usage": map[string]any{"input_tokens": 0, "output_tokens": 0}}})}
}

func (t *ChunksToEvents) closeBlock() []Event {
	if t.open == "" {
		return nil
	}
	e := ev("content_block_stop", map[string]any{"index": t.block})
	t.open = ""
	t.block++
	return []Event{e}
}

// Feed consumes one OpenAI chunk payload (the JSON after "data: ").
func (t *ChunksToEvents) Feed(data []byte) []Event {
	var c struct {
		ID      string `json:"id"`
		Choices []struct {
			Delta struct {
				Content   *string `json:"content"`
				ToolCalls []struct {
					Index    int    `json:"index"`
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
			FinishReason *string `json:"finish_reason"`
		} `json:"choices"`
	}
	if json.Unmarshal(data, &c) != nil {
		return nil
	}
	var out []Event
	if !t.started {
		out = append(out, t.start(c.ID)...)
	}
	for _, ch := range c.Choices {
		if ch.Delta.Content != nil && *ch.Delta.Content != "" {
			if t.open != "text" {
				out = append(out, t.closeBlock()...)
				out = append(out, ev("content_block_start", map[string]any{"index": t.block,
					"content_block": map[string]any{"type": "text", "text": ""}}))
				t.open = "text"
			}
			out = append(out, ev("content_block_delta", map[string]any{"index": t.block,
				"delta": map[string]any{"type": "text_delta", "text": *ch.Delta.Content}}))
		}
		for _, tc := range ch.Delta.ToolCalls {
			// a call starts when we first see its index, or when that index gets a different id
			// (some providers repeat the same id on every fragment: that must not split the call)
			prev, known := t.toolID[tc.Index]
			if !known || (tc.ID != "" && tc.ID != prev) {
				out = append(out, t.closeBlock()...)
				id := tc.ID
				if id == "" {
					id = "toolu_gw_" + strconv.Itoa(tc.Index)
				}
				out = append(out, ev("content_block_start", map[string]any{"index": t.block,
					"content_block": map[string]any{"type": "tool_use", "id": id, "name": tc.Function.Name, "input": map[string]any{}}}))
				t.open = "tool"
				t.toolBlock[tc.Index] = t.block
				t.toolID[tc.Index] = id
			}
			if tc.Function.Arguments != "" {
				out = append(out, ev("content_block_delta", map[string]any{"index": t.toolBlock[tc.Index],
					"delta": map[string]any{"type": "input_json_delta", "partial_json": tc.Function.Arguments}}))
			}
		}
		if ch.FinishReason != nil && *ch.FinishReason != "" {
			if s, ok := finishToStop[*ch.FinishReason]; ok {
				t.stop = s
			} else {
				t.stop = "end_turn"
			}
		}
	}
	return out
}

// Finish ends the message. usage is what the provider reported (nil if it never did).
func (t *ChunksToEvents) Finish(usage *chat.Usage) []Event {
	var out []Event
	if !t.started {
		out = append(out, t.start("")...)
	}
	out = append(out, t.closeBlock()...)
	u := map[string]any{"output_tokens": 0}
	if usage != nil {
		u = map[string]any{"output_tokens": usage.CompletionTokens, "input_tokens": usage.PromptTokens - usage.CachedTokens,
			"cache_read_input_tokens": usage.CachedTokens, "cache_creation_input_tokens": 0}
	}
	out = append(out, ev("message_delta", map[string]any{"delta": map[string]any{"stop_reason": t.stop, "stop_sequence": nil}, "usage": u}))
	out = append(out, ev("message_stop", map[string]any{}))
	return out
}
