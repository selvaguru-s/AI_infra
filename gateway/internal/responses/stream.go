package responses

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/chat"
)

// Event is one Responses SSE event (`event: Name` + `data: Data`).
type Event struct {
	Name string
	Data []byte
}

type toolItem struct {
	itemID, callID, name string
	args                 strings.Builder
	outIdx               int
}

// ChunksToEvents turns an OpenAI chunk stream into Responses API stream events (text and function
// calls). Items are emitted sequentially, which is how providers stream in practice.
type ChunksToEvents struct {
	req     *Request
	model   string
	respID  string
	created int64
	seq     int
	started bool
	nextOut int
	text    *textItem
	tool    *toolItem
	toolIDs map[int]string // chat tool_calls index -> call id
	items   []any          // completed output items, in order
	finish  string
}

type textItem struct {
	itemID string
	outIdx int
	buf    strings.Builder
}

func NewChunksToEvents(req *Request, model string, now time.Time) *ChunksToEvents {
	return &ChunksToEvents{req: req, model: model, created: now.Unix(), toolIDs: map[int]string{}, finish: "stop"}
}

func (t *ChunksToEvents) ev(name string, v map[string]any) Event {
	v["type"] = name
	v["sequence_number"] = t.seq
	t.seq++
	b, _ := json.Marshal(v)
	return Event{Name: name, Data: b}
}

func (t *ChunksToEvents) start(id string) []Event {
	t.started = true
	id = strings.TrimPrefix(id, "chatcmpl-")
	if id == "" {
		id = "gw" + strconv.FormatInt(t.created, 36)
	}
	t.respID = "resp_" + id
	resp := baseResponse(t.req, t.respID, t.model, t.created, "in_progress", nil, nil, "")
	return []Event{t.ev("response.created", map[string]any{"response": resp}), t.ev("response.in_progress", map[string]any{"response": resp})}
}

// closeOpen finishes the currently open text or tool item.
func (t *ChunksToEvents) closeOpen() []Event {
	var out []Event
	if x := t.text; x != nil {
		text := x.buf.String()
		part := map[string]any{"type": "output_text", "text": text, "annotations": []any{}}
		item := map[string]any{"id": x.itemID, "type": "message", "status": "completed", "role": "assistant", "content": []any{part}}
		out = append(out,
			t.ev("response.output_text.done", map[string]any{"item_id": x.itemID, "output_index": x.outIdx, "content_index": 0, "text": text, "logprobs": []any{}}),
			t.ev("response.content_part.done", map[string]any{"item_id": x.itemID, "output_index": x.outIdx, "content_index": 0, "part": part}),
			t.ev("response.output_item.done", map[string]any{"output_index": x.outIdx, "item": item}))
		t.items = append(t.items, item)
		t.text = nil
	}
	if x := t.tool; x != nil {
		args := x.args.String()
		if strings.TrimSpace(args) == "" {
			args = "{}"
		}
		item := map[string]any{"id": x.itemID, "type": "function_call", "status": "completed", "call_id": x.callID, "name": x.name, "arguments": args}
		out = append(out,
			t.ev("response.function_call_arguments.done", map[string]any{"item_id": x.itemID, "output_index": x.outIdx, "arguments": args}),
			t.ev("response.output_item.done", map[string]any{"output_index": x.outIdx, "item": item}))
		t.items = append(t.items, item)
		t.tool = nil
	}
	return out
}

// Feed consumes one OpenAI chunk payload.
func (t *ChunksToEvents) Feed(data []byte) []Event {
	var c struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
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
		if c.Model != "" {
			t.model = c.Model
		}
		out = append(out, t.start(c.ID)...)
	}
	for _, ch := range c.Choices {
		if ch.Delta.Content != nil && *ch.Delta.Content != "" {
			if t.text == nil {
				out = append(out, t.closeOpen()...)
				x := &textItem{itemID: "msg_" + strings.TrimPrefix(t.respID, "resp_") + "_" + strconv.Itoa(t.nextOut), outIdx: t.nextOut}
				t.nextOut++
				t.text = x
				out = append(out,
					t.ev("response.output_item.added", map[string]any{"output_index": x.outIdx, "item": map[string]any{"id": x.itemID, "type": "message", "status": "in_progress", "role": "assistant", "content": []any{}}}),
					t.ev("response.content_part.added", map[string]any{"item_id": x.itemID, "output_index": x.outIdx, "content_index": 0, "part": map[string]any{"type": "output_text", "text": "", "annotations": []any{}}}))
			}
			t.text.buf.WriteString(*ch.Delta.Content)
			out = append(out, t.ev("response.output_text.delta", map[string]any{"item_id": t.text.itemID, "output_index": t.text.outIdx, "content_index": 0, "delta": *ch.Delta.Content, "logprobs": []any{}}))
		}
		for _, tc := range ch.Delta.ToolCalls {
			prev, known := t.toolIDs[tc.Index]
			if !known || (tc.ID != "" && tc.ID != prev) { // a new call starts (providers may repeat the id on every fragment)
				out = append(out, t.closeOpen()...)
				callID := tc.ID
				if callID == "" {
					callID = "call_gw_" + strconv.Itoa(tc.Index)
				}
				x := &toolItem{itemID: "fc_" + callID, callID: callID, name: tc.Function.Name, outIdx: t.nextOut}
				t.nextOut++
				t.tool = x
				t.toolIDs[tc.Index] = callID
				out = append(out, t.ev("response.output_item.added", map[string]any{"output_index": x.outIdx,
					"item": map[string]any{"id": x.itemID, "type": "function_call", "status": "in_progress", "call_id": callID, "name": x.name, "arguments": ""}}))
			}
			if tc.Function.Arguments != "" && t.tool != nil {
				t.tool.args.WriteString(tc.Function.Arguments)
				out = append(out, t.ev("response.function_call_arguments.delta", map[string]any{"item_id": t.tool.itemID, "output_index": t.tool.outIdx, "delta": tc.Function.Arguments}))
			}
		}
		if ch.FinishReason != nil && *ch.FinishReason != "" {
			t.finish = *ch.FinishReason
		}
	}
	return out
}

// Finish ends the response: closes any open item and emits response.completed (or response.incomplete).
func (t *ChunksToEvents) Finish(usage *chat.Usage) []Event {
	var out []Event
	if !t.started {
		out = append(out, t.start("")...)
	}
	out = append(out, t.closeOpen()...)
	status, incomplete := statusFor(t.finish)
	resp := baseResponse(t.req, t.respID, t.model, t.created, status, t.items, usage, incomplete)
	name := "response.completed"
	if status == "incomplete" {
		name = "response.incomplete"
	}
	return append(out, t.ev(name, map[string]any{"response": resp}))
}

// Failure builds the closing events for a stream that broke after bytes were sent.
func (t *ChunksToEvents) Failure(code, message string) []Event {
	var out []Event
	if !t.started {
		out = append(out, t.start("")...)
	}
	resp := baseResponse(t.req, t.respID, t.model, t.created, "failed", t.items, nil, "")
	resp["error"] = map[string]any{"code": code, "message": message}
	out = append(out,
		t.ev("error", map[string]any{"code": code, "message": message, "param": nil}),
		t.ev("response.failed", map[string]any{"response": resp}))
	return out
}

// StreamFailure builds closing events for a NATIVE stream that broke after bytes were sent.
// nextSeq continues the upstream's own sequence numbering.
func StreamFailure(req *Request, model, code, message string, nextSeq int) []Event {
	t := &ChunksToEvents{req: req, model: model, created: time.Now().Unix(), seq: nextSeq, started: true, respID: "resp_gw_failed", toolIDs: map[int]string{}}
	return t.Failure(code, message)
}
