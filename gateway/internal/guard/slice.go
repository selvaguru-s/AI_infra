package guard

import (
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The judge view (Phase 4, G5): the ONLY text a security model (a small classifier now, a bigger LLM judge later) is ever given.
//
// A model-based guardrail does not read a request. It reads a slice of it that a Profile allows, cut into chunks a small model can take:
//
//	input   what a person or a tool supplied in the LATEST turn (the user's new message, tool results, documents the caller attached),
//	        optionally the system prompt; never earlier turns (they were checked when they were new), never tool definitions,
//	        never images or files, never the parts of the request that are settings
//	output  the text the model wrote and the tool calls it made (name and arguments)
//
// "Latest turn" is everything after the last assistant message of the conversation. Every request repeats the whole history, so checking all
// of it each time would re-find the same thing on every call, cost more, and make a model judge text it was already judged on.
//
// Everything here is pure: bytes in, text out, nothing is logged or stored, and nothing outside the allowed kinds can be returned.

// Kind says where a piece of text came from. A Profile lists the kinds a check may see.
type Kind string

const (
	KindUser     Kind = "user"        // what the person wrote
	KindTool     Kind = "tool_result" // what a tool returned (the main way indirect injections arrive)
	KindDocument Kind = "document"    // a document or search result the caller attached as text (retrieved text)
	KindSystem   Kind = "system"      // the developer's system prompt (trusted by default, so no profile includes it unless asked)
	KindAnswer   Kind = "answer"      // what the model wrote
	KindToolCall Kind = "tool_call"   // a tool the model asked to run: its name and arguments
)

// Profile is one check type's view: which kinds it may see, and whether only the latest turn counts for the input kinds.
type Profile struct {
	Name       string
	Kinds      map[Kind]bool
	LatestOnly bool // input kinds come from the latest turn only
}

func kinds(ks ...Kind) map[Kind]bool {
	m := map[Kind]bool{}
	for _, k := range ks {
		m[k] = true
	}
	return m
}

// The profiles of the model guardrails. A guardrail uses the one with its name; a new check type adds one here, in the module that adds the check.
var (
	// ProfileInjection: instructions hidden in what the model reads. The user's new message and, above all, tool results and attached documents.
	// The system prompt is the developer's own text and is not judged (a rule such as "refuse if the user says ignore your instructions" would
	// be flagged on every call); a project that pastes retrieved text into its system prompt can ask for it with WithSystem.
	ProfileInjection = Profile{Name: "injection", Kinds: kinds(KindUser, KindTool, KindDocument), LatestOnly: true}
	// ProfileHarmIn: harmful content a person sends.
	ProfileHarmIn = Profile{Name: "harm_in", Kinds: kinds(KindUser), LatestOnly: true}
	// ProfilePIIIn: personal data a person or a tool sends. Every turn, because masking has to cover the whole conversation that goes out.
	ProfilePIIIn = Profile{Name: "pii_in", Kinds: kinds(KindUser, KindTool, KindDocument)}
	// ProfileAnswer: the model's answer text, for harm, personal data and prompt-leak checks.
	ProfileAnswer = Profile{Name: "answer", Kinds: kinds(KindAnswer)}
	// ProfileToolCalls: the tools the model asked to run.
	ProfileToolCalls = Profile{Name: "tool_calls", Kinds: kinds(KindToolCall)}
)

// WithSystem returns the profile with the system prompt added.
func (p Profile) WithSystem() Profile {
	k := map[Kind]bool{KindSystem: true}
	for kind := range p.Kinds {
		k[kind] = true
	}
	p.Kinds = k
	return p
}

// Segment is one continuous piece of text of one kind.
type Segment struct {
	Kind Kind
	Text string
}

// rawSeg is a segment with the position that decides whether it is in the latest turn.
type rawSeg struct {
	Segment
	turn int // index of the message or item it came from
}

// InputSegments returns the pieces of a request (caller format) that the profile allows, in order.
func InputSegments(api string, body []byte, p Profile) ([]Segment, error) {
	v, err := decode(body)
	if err != nil {
		return nil, err
	}
	top, ok := v.(map[string]any)
	if !ok {
		return nil, io.ErrUnexpectedEOF
	}
	var segs []rawSeg
	lastAssistant := -1 // index of the last message or item the model wrote
	add := func(kind Kind, turn int, text string) {
		if text != "" {
			segs = append(segs, rawSeg{Segment{kind, text}, turn})
		}
	}
	switch api {
	case APIChat:
		msgs, _ := top["messages"].([]any)
		for i, m := range msgs {
			mm, ok := m.(map[string]any)
			if !ok {
				continue
			}
			switch str(mm, "role") {
			case "system", "developer":
				collect(mm["content"], "text", func(s string) { add(KindSystem, i, s) })
			case "user":
				collect(mm["content"], "text", func(s string) { add(KindUser, i, s) })
			case "tool", "function":
				collect(mm["content"], "text", func(s string) { add(KindTool, i, s) })
			case "assistant":
				lastAssistant = i
			}
		}
	case APIMessages:
		collect(top["system"], "text", func(s string) { add(KindSystem, -1, s) })
		msgs, _ := top["messages"].([]any)
		for i, m := range msgs {
			mm, ok := m.(map[string]any)
			if !ok {
				continue
			}
			switch str(mm, "role") {
			case "assistant":
				lastAssistant = i
			case "user":
				switch c := mm["content"].(type) {
				case string:
					add(KindUser, i, c)
				case []any:
					for _, b := range c {
						bm, ok := b.(map[string]any)
						if !ok {
							continue
						}
						switch str(bm, "type") {
						case "text":
							add(KindUser, i, str(bm, "text"))
						case "tool_result":
							collect(bm["content"], "text", func(s string) { add(KindTool, i, s) })
						case "document", "search_result":
							for _, s := range documentText(bm) {
								add(KindDocument, i, s)
							}
						}
					}
				}
			}
		}
	case APIResponses:
		collect(top["instructions"], "text", func(s string) { add(KindSystem, -1, s) })
		switch in := top["input"].(type) {
		case string:
			add(KindUser, 0, in)
		case []any:
			for i, it := range in {
				im, ok := it.(map[string]any)
				if !ok {
					continue
				}
				switch t := str(im, "type"); {
				case t == "function_call_output":
					add(KindTool, i, str(im, "output"))
				case t == "function_call" || t == "reasoning":
					lastAssistant = i
				case str(im, "role") == "assistant":
					lastAssistant = i
				case str(im, "role") == "system" || str(im, "role") == "developer":
					collect(im["content"], "text", func(s string) { add(KindSystem, i, s) })
				case str(im, "role") == "user":
					collect(im["content"], "text", func(s string) { add(KindUser, i, s) })
				}
			}
		}
	case APIEmbeddings:
		switch in := top["input"].(type) {
		case string:
			add(KindUser, 0, in)
		case []any:
			for i, it := range in {
				if sv, ok := it.(string); ok {
					add(KindUser, i, sv)
				}
			}
		}
	default:
		return nil, io.ErrUnexpectedEOF
	}

	// the latest turn starts after the last assistant message; when the conversation ends with one (a prefill), fall back to the last
	// message a person or tool wrote, so the slice is never empty just because of the shape
	first := lastAssistant + 1
	if p.LatestOnly {
		hasTail := false
		for _, s := range segs {
			if s.Kind != KindSystem && s.turn >= first {
				hasTail = true
			}
		}
		if !hasTail {
			first = 0
			for _, s := range segs {
				if s.Kind != KindSystem && s.turn > first {
					first = s.turn
				}
			}
		}
	}
	var out []Segment
	for _, s := range segs {
		if !p.Kinds[s.Kind] {
			continue
		}
		if p.LatestOnly && s.Kind != KindSystem && s.turn < first {
			continue
		}
		out = append(out, s.Segment)
	}
	return out, nil
}

// documentText returns the text of an Anthropic document or search_result block. A document whose source is a file (base64 PDF, a URL) is not
// text we have, and is not read.
func documentText(b map[string]any) []string {
	var out []string
	if src, ok := b["source"].(map[string]any); ok {
		switch str(src, "type") {
		case "text":
			if s := str(src, "data"); s != "" {
				out = append(out, s)
			}
		case "content":
			collect(src["content"], "text", func(s string) { out = append(out, s) })
		}
	}
	collect(b["content"], "text", func(s string) { out = append(out, s) }) // search_result and document "content"
	return out
}

// OutputSegments returns the model's answer text and tool calls from an answer in the caller's format. For a stream, body is the raw event
// stream as the client received it.
func OutputSegments(api string, stream bool, body []byte, p Profile) []Segment {
	var segs []Segment
	if p.Kinds[KindAnswer] {
		if t := AnswerText(api, stream, body); t != "" {
			segs = append(segs, Segment{KindAnswer, t})
		}
	}
	if p.Kinds[KindToolCall] {
		for _, c := range toolCalls(api, stream, body) {
			segs = append(segs, Segment{KindToolCall, c})
		}
	}
	return segs
}

// toolCalls returns each tool call of an answer as "name arguments".
func toolCalls(api string, stream bool, body []byte) []string {
	if stream {
		return streamToolCalls(api, body)
	}
	v, err := decode(body)
	if err != nil {
		return nil
	}
	top, _ := v.(map[string]any)
	var out []string
	call := func(name, args string) {
		if s := strings.TrimSpace(name + " " + args); s != "" {
			out = append(out, s)
		}
	}
	switch api {
	case APIChat:
		choices, _ := top["choices"].([]any)
		for _, c := range choices {
			cm, _ := c.(map[string]any)
			msg, _ := cm["message"].(map[string]any)
			calls, _ := msg["tool_calls"].([]any)
			for _, tc := range calls {
				tm, _ := tc.(map[string]any)
				fn, _ := tm["function"].(map[string]any)
				call(str(fn, "name"), str(fn, "arguments"))
			}
			if fn, ok := msg["function_call"].(map[string]any); ok { // the older single-call field
				call(str(fn, "name"), str(fn, "arguments"))
			}
		}
	case APIMessages:
		blocks, _ := top["content"].([]any)
		for _, b := range blocks {
			bm, _ := b.(map[string]any)
			if str(bm, "type") == "tool_use" {
				args, _ := json.Marshal(bm["input"])
				call(str(bm, "name"), string(args))
			}
		}
	case APIResponses:
		items, _ := top["output"].([]any)
		for _, it := range items {
			im, _ := it.(map[string]any)
			if str(im, "type") == "function_call" {
				call(str(im, "name"), str(im, "arguments"))
			}
		}
	}
	return out
}

// streamToolCalls rebuilds the tool calls of a captured event stream from their fragments.
func streamToolCalls(api string, raw []byte) []string {
	type acc struct{ name, args strings.Builder }
	calls := map[string]*acc{}
	var order []string
	get := func(id string) *acc {
		if calls[id] == nil {
			calls[id] = &acc{}
			order = append(order, id)
		}
		return calls[id]
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(line[5:])
		if len(data) == 0 || data[0] != '{' {
			continue
		}
		var ev map[string]any
		if json.Unmarshal([]byte(data), &ev) != nil {
			continue
		}
		switch api {
		case APIChat:
			choices, _ := ev["choices"].([]any)
			for _, c := range choices {
				cm, _ := c.(map[string]any)
				delta, _ := cm["delta"].(map[string]any)
				tcs, _ := delta["tool_calls"].([]any)
				for _, tc := range tcs {
					tm, _ := tc.(map[string]any)
					idx, _ := tm["index"].(float64)
					a := get("c" + strconv.Itoa(int(idx)))
					fn, _ := tm["function"].(map[string]any)
					a.name.WriteString(str(fn, "name"))
					a.args.WriteString(str(fn, "arguments"))
				}
			}
		case APIMessages:
			switch str(ev, "type") {
			case "content_block_start":
				if cb, ok := ev["content_block"].(map[string]any); ok && str(cb, "type") == "tool_use" {
					idx, _ := ev["index"].(float64)
					get("m" + strconv.Itoa(int(idx))).name.WriteString(str(cb, "name"))
				}
			case "content_block_delta":
				if d, ok := ev["delta"].(map[string]any); ok && str(d, "type") == "input_json_delta" {
					idx, _ := ev["index"].(float64)
					get("m" + strconv.Itoa(int(idx))).args.WriteString(str(d, "partial_json"))
				}
			}
		case APIResponses:
			switch str(ev, "type") {
			case "response.output_item.added":
				if it, ok := ev["item"].(map[string]any); ok && str(it, "type") == "function_call" {
					get("r" + str(it, "id")).name.WriteString(str(it, "name"))
				}
			case "response.function_call_arguments.delta":
				get("r" + str(ev, "item_id")).args.WriteString(str(ev, "delta"))
			}
		}
	}
	var out []string
	for _, id := range order {
		if s := strings.TrimSpace(calls[id].name.String() + " " + calls[id].args.String()); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// ---------------------------------------------------------------- caps and chunks

// Limits cap what a model is given. The defaults suit a classifier with a 512-token window and a total of about 2,000 tokens.
type Limits struct {
	ChunkChars int // the size of one chunk (4 characters are about one token)
	Overlap    int // characters shared by neighbouring chunks of one segment, so something cut at a boundary is whole in one of them
	PerSegment int // chunks kept of one segment: the first half and the last half (injections sit at the start or the end)
	MaxChunks  int // chunks of the whole slice
}

// DefaultLimits: 2,000-character chunks (about 500 tokens), 200 characters of overlap, 4 per segment, 4 in all (about 2,000 tokens).
var DefaultLimits = Limits{ChunkChars: 2000, Overlap: 200, PerSegment: 4, MaxChunks: 4}

// Chunk is one piece of text for one model call.
type Chunk struct {
	Kind    Kind
	Text    string
	Segment int // which segment it came from
	Part    int // 0-based position inside its segment, counted before anything was dropped
	Parts   int // how many chunks the whole segment made
}

// Slice is the capped, chunked view: what a model gets.
type Slice struct {
	Chunks  []Chunk
	Dropped int // chunks cut by the caps (the middle of long segments, then the oldest segments)
}

// Truncated reports whether the caps cut anything.
func (s Slice) Truncated() bool { return s.Dropped > 0 }

// Tokens estimates the size of the slice in tokens (4 characters each).
func (s Slice) Tokens() int {
	n := 0
	for _, c := range s.Chunks {
		n += (len(c.Text) + 3) / 4
	}
	return n
}

// Texts returns the chunk texts in order.
func (s Slice) Texts() []string {
	out := make([]string, len(s.Chunks))
	for i, c := range s.Chunks {
		out[i] = c.Text
	}
	return out
}

func (l Limits) normalized() Limits {
	d := DefaultLimits
	if l.ChunkChars <= 0 {
		l.ChunkChars = d.ChunkChars
	}
	if l.Overlap < 0 || l.Overlap >= l.ChunkChars {
		l.Overlap = min(d.Overlap, l.ChunkChars/10)
	}
	if l.PerSegment <= 0 {
		l.PerSegment = d.PerSegment
	}
	if l.MaxChunks <= 0 {
		l.MaxChunks = d.MaxChunks
	}
	return l
}

// Build cuts the segments into chunks and applies the caps. The rules, in order:
//  1. a segment longer than ChunkChars is cut into overlapping chunks, always on a character boundary
//  2. a segment of more than PerSegment chunks keeps its first half and its last half
//  3. over MaxChunks in all, the segment with the most chunks loses its middle chunk, and again, until the slice fits
//  4. if there are more segments than MaxChunks, the oldest ones go (the latest text is the most likely to hold the attack)
func (l Limits) Build(segs []Segment) Slice {
	l = l.normalized()
	type seg struct {
		kind   Kind
		chunks []Chunk
	}
	var all []seg
	dropped := 0
	for i, s := range segs {
		if strings.TrimSpace(s.Text) == "" {
			continue
		}
		cs := cut(s.Text, l.ChunkChars, l.Overlap)
		n := len(cs)
		chunks := make([]Chunk, n)
		for j, t := range cs {
			chunks[j] = Chunk{Kind: s.Kind, Text: t, Segment: i, Part: j, Parts: n}
		}
		if n > l.PerSegment {
			head := l.PerSegment / 2
			tail := l.PerSegment - head
			dropped += n - l.PerSegment
			chunks = append(append([]Chunk(nil), chunks[:head]...), chunks[n-tail:]...)
		}
		all = append(all, seg{s.Kind, chunks})
	}
	total := func() int {
		n := 0
		for _, s := range all {
			n += len(s.chunks)
		}
		return n
	}
	for total() > l.MaxChunks {
		best := -1
		for i, s := range all {
			if len(s.chunks) > 1 && (best < 0 || len(s.chunks) > len(all[best].chunks)) {
				best = i
			}
		}
		if best < 0 { // every segment is down to one chunk: drop the oldest segment
			dropped += len(all[0].chunks)
			all = all[1:]
			continue
		}
		c := all[best].chunks
		mid := len(c) / 2
		all[best].chunks = append(append([]Chunk(nil), c[:mid]...), c[mid+1:]...)
		dropped++
	}
	var out Slice
	out.Dropped = dropped
	for _, s := range all {
		out.Chunks = append(out.Chunks, s.chunks...)
	}
	return out
}

// cut splits text into chunks of at most size characters (runes are never split) that overlap by overlap characters.
func cut(text string, size, overlap int) []string {
	if len(text) <= size {
		return []string{text}
	}
	var out []string
	for start := 0; start < len(text); {
		end := min(start+size, len(text))
		for end < len(text) && !utf8.RuneStart(text[end]) { // do not end inside a character
			end--
		}
		out = append(out, text[start:end])
		if end >= len(text) {
			break
		}
		next := end - overlap
		for next > start && !utf8.RuneStart(text[next]) {
			next--
		}
		if next <= start { // no progress possible (tiny size): move on
			next = end
		}
		start = next
	}
	return out
}

// InputSlice is the whole input view in one call: the allowed segments of the request, capped and chunked.
func (l Limits) InputSlice(api string, body []byte, p Profile) (Slice, error) {
	segs, err := InputSegments(api, body, p)
	if err != nil {
		return Slice{}, err
	}
	return l.Build(segs), nil
}

// OutputSlice is the whole output view in one call.
func (l Limits) OutputSlice(api string, stream bool, body []byte, p Profile) Slice {
	return l.Build(OutputSegments(api, stream, body, p))
}
