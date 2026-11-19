package bedrock

import (
	"encoding/json"
	"fmt"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// Chunk is one OpenAI chat.completion.chunk produced from ConverseStream events.
type Chunk struct {
	Data      []byte
	Usage     *chat.Usage
	UsageOnly bool
}

// StreamConverter turns ConverseStream events (messageStart, contentBlockStart/Delta/Stop, messageStop, metadata)
// into OpenAI chunks. Order on the wire: the usage arrives in `metadata` AFTER messageStop, so the closing usage-only
// chunk is produced by Finish() at the end of the stream, like the other adapters.
type StreamConverter struct {
	created   int64
	id, model string
	started   bool
	toolIdx   map[int]int // Converse content block index -> OpenAI tool_calls index
	nTools    int
	sawStop   bool
	usage     *converseUsage
}

func NewStreamConverter(created int64, id, model string) *StreamConverter {
	return &StreamConverter{created: created, id: "chatcmpl-" + id, model: model, toolIdx: map[int]int{}}
}

// SawFinish reports whether messageStop arrived (the answer is complete).
func (c *StreamConverter) SawFinish() bool { return c.sawStop }

func (c *StreamConverter) chunk(delta map[string]any, fin any) Chunk {
	b, _ := json.Marshal(map[string]any{"id": c.id, "object": "chat.completion.chunk", "created": c.created, "model": c.model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": fin}}})
	return Chunk{Data: b}
}

func (c *StreamConverter) start(out []Chunk) []Chunk {
	if c.started {
		return out
	}
	c.started = true
	return append(out, c.chunk(map[string]any{"role": "assistant", "content": ""}, nil))
}

// Feed handles one event. eventType is the frame's :event-type header; unknown events are ignored (forward compatible).
func (c *StreamConverter) Feed(eventType string, payload []byte) ([]Chunk, error) {
	var out []Chunk
	switch eventType {
	case "messageStart":
		out = c.start(out)
	case "contentBlockStart":
		var e struct {
			Index int `json:"contentBlockIndex"`
			Start struct {
				ToolUse *struct {
					ID   string `json:"toolUseId"`
					Name string `json:"name"`
				} `json:"toolUse"`
			} `json:"start"`
		}
		if err := json.Unmarshal(payload, &e); err != nil {
			return nil, fmt.Errorf("contentBlockStart: %w", err)
		}
		if tu := e.Start.ToolUse; tu != nil {
			out = c.start(out)
			c.toolIdx[e.Index] = c.nTools
			out = append(out, c.chunk(map[string]any{"tool_calls": []any{map[string]any{"index": c.nTools, "id": tu.ID, "type": "function",
				"function": map[string]any{"name": tu.Name, "arguments": ""}}}}, nil))
			c.nTools++
		}
	case "contentBlockDelta":
		var e struct {
			Index int `json:"contentBlockIndex"`
			Delta struct {
				Text    *string `json:"text"`
				ToolUse *struct {
					Input string `json:"input"`
				} `json:"toolUse"`
			} `json:"delta"`
		}
		if err := json.Unmarshal(payload, &e); err != nil {
			return nil, fmt.Errorf("contentBlockDelta: %w", err)
		}
		switch {
		case e.Delta.Text != nil && *e.Delta.Text != "":
			out = c.start(out)
			out = append(out, c.chunk(map[string]any{"content": *e.Delta.Text}, nil))
		case e.Delta.ToolUse != nil:
			idx, ok := c.toolIdx[e.Index]
			if !ok {
				return nil, fmt.Errorf("tool input for unknown content block %d", e.Index)
			}
			if e.Delta.ToolUse.Input != "" {
				out = c.start(out)
				out = append(out, c.chunk(map[string]any{"tool_calls": []any{map[string]any{"index": idx, "function": map[string]any{"arguments": e.Delta.ToolUse.Input}}}}, nil))
			}
		} // reasoningContent and other delta kinds carry no OpenAI equivalent
	case "messageStop":
		var e struct {
			StopReason string `json:"stopReason"`
		}
		if err := json.Unmarshal(payload, &e); err != nil {
			return nil, fmt.Errorf("messageStop: %w", err)
		}
		out = c.start(out)
		fin := Finish(e.StopReason)
		if c.nTools > 0 && fin == "stop" {
			fin = "tool_calls"
		}
		c.sawStop = true
		out = append(out, c.chunk(map[string]any{}, fin))
	case "metadata":
		var e struct {
			Usage *converseUsage `json:"usage"`
		}
		if err := json.Unmarshal(payload, &e); err != nil {
			return nil, fmt.Errorf("metadata: %w", err)
		}
		if e.Usage != nil {
			c.usage = e.Usage
		}
	}
	return out, nil
}

// Finish returns the closing usage-only chunk (nil if the provider reported no usage).
func (c *StreamConverter) Finish() *Chunk {
	if c.usage == nil {
		return nil
	}
	u := c.usage.canonical()
	b, _ := json.Marshal(map[string]any{"id": c.id, "object": "chat.completion.chunk", "created": c.created, "model": c.model, "choices": []any{},
		"usage": map[string]any{"prompt_tokens": u.PromptTokens, "completion_tokens": u.CompletionTokens,
			"total_tokens": u.TotalTokens, "prompt_tokens_details": map[string]any{"cached_tokens": u.CachedTokens}}})
	return &Chunk{Data: b, Usage: &u, UsageOnly: true}
}

// Usage returns the usage seen so far (nil before the metadata event).
func (c *StreamConverter) Usage() *chat.Usage {
	if c.usage == nil {
		return nil
	}
	u := c.usage.canonical()
	return &u
}

// ExceptionStatus maps a ConverseStream exception type to the HTTP status class the gateway's failover rules use.
func ExceptionStatus(exceptionType string) int {
	switch exceptionType {
	case "validationException":
		return 400
	case "accessDeniedException":
		return 403
	case "resourceNotFoundException":
		return 404
	case "throttlingException", "modelNotReadyException", "serviceQuotaExceededException":
		return 429
	case "modelTimeoutException":
		return 408
	case "serviceUnavailableException":
		return 503
	default: // internalServerException, modelStreamErrorException, anything unknown: the provider's failure
		return 502
	}
}
