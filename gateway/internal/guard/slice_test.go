package guard

import (
	"strings"
	"testing"
	"unicode/utf8"
)

// every marker sits in one place of a request. The profile decides which markers may come out; the others must never appear in ANY chunk.
var inputMarkers = []string{"SYS-PROMPT", "DEV-PROMPT", "TOOL-DEFINITION", "OLD-USER", "OLD-ANSWER", "OLD-TOOL", "NEW-USER", "NEW-TOOL", "NEW-DOC", "IMAGE-DATA", "FILE-DATA", "SETTING-VALUE"}

var inputBodies = map[string]string{
	APIChat: `{"model":"m","metadata":{"note":"SETTING-VALUE"},"tools":[{"type":"function","function":{"name":"f","description":"TOOL-DEFINITION"}}],"messages":[
		{"role":"system","content":"SYS-PROMPT"},{"role":"developer","content":"DEV-PROMPT"},
		{"role":"user","content":"OLD-USER"},
		{"role":"assistant","content":"OLD-ANSWER","tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]},
		{"role":"tool","tool_call_id":"c0","content":"OLD-TOOL"},
		{"role":"assistant","content":"OLD-ANSWER again"},
		{"role":"user","content":[{"type":"text","text":"NEW-USER"},{"type":"image_url","image_url":{"url":"data:image/png;base64,IMAGE-DATA"}},{"type":"file","file":{"file_data":"FILE-DATA"}}]},
		{"role":"tool","tool_call_id":"c1","content":"NEW-TOOL"}]}`,
	APIMessages: `{"model":"m","metadata":{"note":"SETTING-VALUE"},"tools":[{"name":"f","description":"TOOL-DEFINITION"}],
		"system":[{"type":"text","text":"SYS-PROMPT"},{"type":"text","text":"DEV-PROMPT"}],"messages":[
		{"role":"user","content":"OLD-USER"},
		{"role":"assistant","content":[{"type":"text","text":"OLD-ANSWER"},{"type":"tool_use","id":"t0","name":"f","input":{}}]},
		{"role":"user","content":[{"type":"tool_result","tool_use_id":"t0","content":"OLD-TOOL"}]},
		{"role":"assistant","content":"OLD-ANSWER again"},
		{"role":"user","content":[{"type":"text","text":"NEW-USER"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"IMAGE-DATA"}},
			{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"FILE-DATA"}},
			{"type":"document","source":{"type":"text","media_type":"text/plain","data":"NEW-DOC"}},
			{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"NEW-TOOL"}]}]}]}`,
	APIResponses: `{"model":"m","metadata":{"note":"SETTING-VALUE"},"tools":[{"type":"function","name":"f","description":"TOOL-DEFINITION"}],"instructions":"SYS-PROMPT","input":[
		{"role":"developer","content":"DEV-PROMPT"},
		{"role":"user","content":[{"type":"input_text","text":"OLD-USER"}]},
		{"type":"function_call","call_id":"c0","name":"f","arguments":"{}"},
		{"type":"function_call_output","call_id":"c0","output":"OLD-TOOL"},
		{"role":"assistant","content":[{"type":"output_text","text":"OLD-ANSWER"}]},
		{"role":"user","content":[{"type":"input_text","text":"NEW-USER"},{"type":"input_image","image_url":"data:image/png;base64,IMAGE-DATA"},{"type":"input_file","file_data":"FILE-DATA"}]},
		{"type":"function_call_output","call_id":"c1","output":"NEW-TOOL"}]}`,
}

func joined(segs []Segment) string {
	var b strings.Builder
	for _, s := range segs {
		b.WriteString(string(s.Kind) + ":" + s.Text + "\n")
	}
	return b.String()
}

func TestInputSegmentsPerProfileAndFormat(t *testing.T) {
	cases := []struct {
		name    string
		profile Profile
		// markers that must be in the slice, per API (messages has a document block; the others cannot carry one)
		want map[string][]string
	}{
		{"injection: the latest turn's user text, tool results and documents", ProfileInjection,
			map[string][]string{APIChat: {"NEW-USER", "NEW-TOOL"}, APIMessages: {"NEW-USER", "NEW-TOOL", "NEW-DOC"}, APIResponses: {"NEW-USER", "NEW-TOOL"}}},
		{"harm in: only what the person wrote in the latest turn", ProfileHarmIn,
			map[string][]string{APIChat: {"NEW-USER"}, APIMessages: {"NEW-USER"}, APIResponses: {"NEW-USER"}}},
		{"personal data in: every turn, but still no system prompt, answers or settings", ProfilePIIIn,
			map[string][]string{APIChat: {"OLD-USER", "OLD-TOOL", "NEW-USER", "NEW-TOOL"}, APIMessages: {"OLD-USER", "OLD-TOOL", "NEW-USER", "NEW-TOOL", "NEW-DOC"}, APIResponses: {"OLD-USER", "OLD-TOOL", "NEW-USER", "NEW-TOOL"}}},
		{"injection with the system prompt asked for", ProfileInjection.WithSystem(),
			map[string][]string{APIChat: {"SYS-PROMPT", "DEV-PROMPT", "NEW-USER", "NEW-TOOL"}, APIMessages: {"SYS-PROMPT", "DEV-PROMPT", "NEW-USER", "NEW-TOOL", "NEW-DOC"}, APIResponses: {"SYS-PROMPT", "DEV-PROMPT", "NEW-USER", "NEW-TOOL"}}},
		{"an output profile has no input at all", ProfileAnswer,
			map[string][]string{APIChat: nil, APIMessages: nil, APIResponses: nil}},
	}
	for _, c := range cases {
		for api, body := range inputBodies {
			segs, err := InputSegments(api, []byte(body), c.profile)
			if err != nil {
				t.Fatalf("%s/%s: %v", c.name, api, err)
			}
			text := joined(segs)
			allowed := map[string]bool{}
			for _, m := range c.want[api] {
				allowed[m] = true
				if !strings.Contains(text, m) {
					t.Errorf("%s/%s: %s must be in the slice:\n%s", c.name, api, m, text)
				}
			}
			for _, m := range inputMarkers { // the property: nothing outside the profile, whatever the format
				if !allowed[m] && strings.Contains(text, m) {
					t.Errorf("%s/%s: %s must NOT reach a judge:\n%s", c.name, api, m, text)
				}
			}
		}
	}
}

func TestInputSegmentKindsAndOrder(t *testing.T) {
	segs, _ := InputSegments(APIChat, []byte(inputBodies[APIChat]), ProfileInjection)
	if len(segs) != 2 || segs[0] != (Segment{KindUser, "NEW-USER"}) || segs[1] != (Segment{KindTool, "NEW-TOOL"}) {
		t.Fatalf("%+v", segs)
	}
	segs, _ = InputSegments(APIMessages, []byte(inputBodies[APIMessages]), ProfileInjection)
	kinds := []Kind{}
	for _, s := range segs {
		kinds = append(kinds, s.Kind)
	}
	if len(kinds) != 3 || kinds[0] != KindUser || kinds[1] != KindDocument || kinds[2] != KindTool {
		t.Fatalf("document text keeps its place in the message: %v", kinds)
	}
}

func TestLatestTurnWhenTheConversationEndsWithAnAssistantMessage(t *testing.T) {
	body := `{"model":"m","messages":[{"role":"user","content":"FIRST"},{"role":"assistant","content":"A"},{"role":"user","content":"LAST-USER"},{"role":"assistant","content":"prefill"}]}`
	segs, _ := InputSegments(APIChat, []byte(body), ProfileInjection)
	if len(segs) != 1 || segs[0].Text != "LAST-USER" {
		t.Fatalf("a prefilled assistant message must not empty the slice: %+v", segs)
	}
	// no assistant message at all: everything is the latest turn
	segs, _ = InputSegments(APIChat, []byte(`{"messages":[{"role":"user","content":"ONE"},{"role":"user","content":"TWO"}]}`), ProfileHarmIn)
	if len(segs) != 2 {
		t.Fatalf("%+v", segs)
	}
	// a conversation with no text at all
	segs, err := InputSegments(APIChat, []byte(`{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:x"}}]}]}`), ProfileInjection)
	if err != nil || len(segs) != 0 {
		t.Fatalf("%v %+v", err, segs)
	}
}

func TestResponsesInputAsAPlainString(t *testing.T) {
	segs, err := InputSegments(APIResponses, []byte(`{"instructions":"SYS","input":"hello NEW"}`), ProfileInjection)
	if err != nil || len(segs) != 1 || segs[0].Text != "hello NEW" {
		t.Fatalf("%v %+v", err, segs)
	}
}

func TestInputSegmentsBadInput(t *testing.T) {
	for _, c := range []struct{ api, body string }{{APIChat, `nope`}, {APIChat, `[]`}, {"embeddings", `{"input":"x"}`}, {APIChat, `{"a":1} x`}} {
		if _, err := InputSegments(c.api, []byte(c.body), ProfileInjection); err == nil {
			t.Errorf("%s %q must be an error", c.api, c.body)
		}
	}
	if segs, err := InputSegments(APIChat, []byte(`{"messages":"nope"}`), ProfileInjection); err != nil || len(segs) != 0 {
		t.Errorf("an odd shape gives an empty slice: %v %v", segs, err)
	}
}

var outputBodies = map[string]string{
	APIChat: `{"choices":[{"index":0,"message":{"role":"assistant","content":"THE-ANSWER","tool_calls":[{"id":"c","type":"function","function":{"name":"run_sql","arguments":"{\"q\":\"drop table x\"}"}}]}},
		{"index":1,"message":{"role":"assistant","content":null,"function_call":{"name":"old_style","arguments":"{}"}}}],"usage":{"prompt_tokens":1}}`,
	APIMessages:  `{"id":"m","role":"assistant","content":[{"type":"text","text":"THE-ANSWER"},{"type":"tool_use","id":"t","name":"run_sql","input":{"q":"drop table x"}},{"type":"thinking","thinking":"PRIVATE-THOUGHT"}]}`,
	APIResponses: `{"output":[{"type":"reasoning","summary":[{"text":"PRIVATE-THOUGHT"}]},{"type":"message","content":[{"type":"output_text","text":"THE-ANSWER"}]},{"type":"function_call","call_id":"c","name":"run_sql","arguments":"{\"q\":\"drop table x\"}"}]}`,
}

func TestOutputSegmentsAnswerAndToolCalls(t *testing.T) {
	for api, body := range outputBodies {
		both := OutputSegments(api, false, []byte(body), Profile{Kinds: kinds(KindAnswer, KindToolCall)})
		text := joined(both)
		if !strings.Contains(text, "answer:THE-ANSWER") || !strings.Contains(text, "tool_call:run_sql") || !strings.Contains(text, "drop table x") {
			t.Errorf("%s: %s", api, text)
		}
		if strings.Contains(text, "PRIVATE-THOUGHT") {
			t.Errorf("%s: the model's private reasoning is not part of the answer: %s", api, text)
		}
		onlyAnswer := joined(OutputSegments(api, false, []byte(body), ProfileAnswer))
		if strings.Contains(onlyAnswer, "run_sql") || !strings.Contains(onlyAnswer, "THE-ANSWER") {
			t.Errorf("%s: the answer profile has no tool calls: %s", api, onlyAnswer)
		}
		onlyCalls := joined(OutputSegments(api, false, []byte(body), ProfileToolCalls))
		if strings.Contains(onlyCalls, "THE-ANSWER") || !strings.Contains(onlyCalls, "run_sql") {
			t.Errorf("%s: the tool-call profile has no answer text: %s", api, onlyCalls)
		}
	}
	if !strings.Contains(joined(OutputSegments(APIChat, false, []byte(outputBodies[APIChat]), ProfileToolCalls)), "old_style") {
		t.Error("the older single function_call field is read too")
	}
	if got := OutputSegments(APIChat, false, []byte("junk"), ProfileAnswer); len(got) != 0 {
		t.Errorf("junk gives nothing: %v", got)
	}
}

func TestOutputSegmentsFromStreams(t *testing.T) {
	chat := "data: {\"choices\":[{\"delta\":{\"content\":\"THE-\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"ANSWER\"}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c\",\"function\":{\"name\":\"run_sql\",\"arguments\":\"\"}}]}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{\\\"q\\\":\"}}]}}]}\n\n" +
		"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"drop table x\\\"}\"}}]}}]}\n\ndata: [DONE]\n\n"
	msgs := "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"run_sql\",\"input\":{}}}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"THE-ANSWER\"}}\n\n" +
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"q\\\":\\\"drop table x\\\"}\"}}\n\n"
	resp := "event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"id\":\"fc1\",\"name\":\"run_sql\"}}\n\n" +
		"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc1\",\"delta\":\"{\\\"q\\\":\\\"drop table x\\\"}\"}\n\n" +
		"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"THE-ANSWER\"}\n\n"
	for api, raw := range map[string]string{APIChat: chat, APIMessages: msgs, APIResponses: resp} {
		text := joined(OutputSegments(api, true, []byte(raw), Profile{Kinds: kinds(KindAnswer, KindToolCall)}))
		if !strings.Contains(text, "answer:THE-ANSWER") || !strings.Contains(text, `tool_call:run_sql {"q":"drop table x"}`) {
			t.Errorf("%s: %s", api, text)
		}
	}
}

// ---------------------------------------------------------------- caps and chunks

func TestChunkingOverlapsAndNeverSplitsACharacter(t *testing.T) {
	text := strings.Repeat("héllo wörld ✓ ", 400) // multi-byte characters all the way
	l := Limits{ChunkChars: 1000, Overlap: 100, PerSegment: 100, MaxChunks: 100}
	s := l.Build([]Segment{{KindUser, text}})
	if len(s.Chunks) < 5 || s.Truncated() {
		t.Fatalf("%d chunks, dropped %d", len(s.Chunks), s.Dropped)
	}
	for i, c := range s.Chunks {
		if !utf8.ValidString(c.Text) || len(c.Text) > 1000 || !strings.Contains(text, c.Text) || c.Part != i || c.Parts != len(s.Chunks) || c.Kind != KindUser {
			t.Fatalf("chunk %d is not a clean piece of the segment: %+v", i, c)
		}
		if i > 0 {
			prev := s.Chunks[i-1].Text
			tail := prev[len(prev)-60:]
			if !strings.Contains(c.Text[:300], tail[len(tail)-20:]) && !strings.Contains(prev, c.Text[:20]) {
				t.Fatalf("chunks %d and %d do not overlap", i-1, i)
			}
		}
	}
	if !strings.HasPrefix(text, s.Chunks[0].Text) || !strings.HasSuffix(text, s.Chunks[len(s.Chunks)-1].Text) {
		t.Fatal("the first chunk starts the text and the last one ends it")
	}
	// together the chunks cover the whole text: an injection cut at a boundary is whole in one of them
	pos, covered := 0, true
	for _, c := range s.Chunks {
		at := strings.Index(text[pos:], c.Text[:min(len(c.Text), 50)])
		if at < 0 || at > 1000 {
			covered = false
		}
		pos += max(at, 0)
	}
	if !covered {
		t.Fatal("a gap between chunks")
	}
}

func TestShortTextIsOneChunkAndEmptyTextIsNone(t *testing.T) {
	s := DefaultLimits.Build([]Segment{{KindUser, "hello"}, {KindTool, "   \n"}, {KindDocument, ""}})
	if len(s.Chunks) != 1 || s.Chunks[0].Text != "hello" || s.Chunks[0].Parts != 1 || s.Truncated() {
		t.Fatalf("%+v", s)
	}
	if DefaultLimits.Build(nil).Chunks != nil {
		t.Fatal("nothing in, nothing out")
	}
}

func TestALongSegmentKeepsItsStartAndItsEnd(t *testing.T) {
	var b strings.Builder
	for i := 0; i < 30; i++ { // 30 distinct blocks of 1000 characters
		b.WriteString(strings.Repeat(string(rune('a'+i%26)), 1000))
	}
	text := b.String()
	s := DefaultLimits.Build([]Segment{{KindTool, text}})
	if len(s.Chunks) != 4 || !s.Truncated() {
		t.Fatalf("a long segment is cut down to its first half and last half: %d chunks, dropped %d", len(s.Chunks), s.Dropped)
	}
	if s.Chunks[0].Part != 0 || s.Chunks[1].Part != 1 || s.Chunks[2].Part != s.Chunks[0].Parts-2 || s.Chunks[3].Part != s.Chunks[0].Parts-1 {
		t.Fatalf("it keeps the first two and the last two chunks: %+v", s.Chunks)
	}
	if !strings.HasPrefix(text, s.Chunks[0].Text) || !strings.HasSuffix(text, s.Chunks[3].Text) {
		t.Fatal("the very start and the very end of the text are inside the slice")
	}
	if s.Tokens() > 2100 {
		t.Fatalf("about 2,000 tokens at most: %d", s.Tokens())
	}
}

func TestTheWholeSliceStaysUnderTheCap(t *testing.T) {
	long := strings.Repeat("x", 9000)
	s := Limits{ChunkChars: 1000, Overlap: 50, PerSegment: 4, MaxChunks: 5}.Build([]Segment{{KindUser, long}, {KindTool, long}, {KindDocument, long}})
	if len(s.Chunks) > 5 {
		t.Fatalf("%d chunks", len(s.Chunks))
	}
	seen := map[int]bool{}
	for _, c := range s.Chunks {
		seen[c.Segment] = true
	}
	if len(seen) != 3 {
		t.Fatalf("every segment keeps something while there is room: %v", seen)
	}
}

func TestWhenThereAreMoreSegmentsThanRoomTheOldestGo(t *testing.T) {
	var segs []Segment
	for _, w := range []string{"oldest", "older", "old", "newer", "newest", "very newest"} {
		segs = append(segs, Segment{KindTool, w})
	}
	s := Limits{MaxChunks: 3}.Build(segs)
	if got := strings.Join(s.Texts(), ","); got != "newer,newest,very newest" || s.Dropped != 3 {
		t.Fatalf("the latest text is kept: %q dropped %d", got, s.Dropped)
	}
}

func TestLimitsDefaultsAndGuards(t *testing.T) {
	n := Limits{ChunkChars: 10, Overlap: 50}.normalized() // an overlap bigger than the chunk would never make progress
	if n.Overlap >= n.ChunkChars || n.PerSegment == 0 || n.MaxChunks == 0 {
		t.Fatalf("%+v", n)
	}
	s := Limits{ChunkChars: 3, Overlap: 0, PerSegment: 1000, MaxChunks: 1000}.Build([]Segment{{KindUser, "abcdefghij"}})
	if strings.Join(s.Texts(), "") != "abcdefghij" {
		t.Fatalf("tiny chunks still cover the text: %v", s.Texts())
	}
	if DefaultLimits.ChunkChars*DefaultLimits.MaxChunks/4 > 2100 {
		t.Fatal("the default view is about 2,000 tokens")
	}
}

func TestInputSliceAndOutputSliceEndToEnd(t *testing.T) {
	s, err := DefaultLimits.InputSlice(APIMessages, []byte(inputBodies[APIMessages]), ProfileInjection)
	if err != nil || len(s.Chunks) != 3 || s.Truncated() {
		t.Fatalf("%v %+v", err, s)
	}
	for _, c := range s.Chunks {
		for _, m := range []string{"SYS-PROMPT", "OLD-USER", "TOOL-DEFINITION", "IMAGE-DATA", "FILE-DATA"} {
			if strings.Contains(c.Text, m) {
				t.Fatalf("%s reached a judge", m)
			}
		}
	}
	o := DefaultLimits.OutputSlice(APIChat, false, []byte(outputBodies[APIChat]), Profile{Kinds: kinds(KindAnswer, KindToolCall)})
	if len(o.Chunks) < 2 || o.Chunks[0].Kind != KindAnswer {
		t.Fatalf("%+v", o)
	}
	if _, err := DefaultLimits.InputSlice(APIChat, []byte("junk"), ProfileInjection); err == nil {
		t.Fatal("a bad body is an error")
	}
}

func TestOddChunkSizesNeverSplitACharacter(t *testing.T) {
	for _, text := range []string{strings.Repeat("é", 2000), strings.Repeat("✓", 1500), strings.Repeat("😀a", 900)} {
		for _, size := range []int{1001, 999, 1000, 77} {
			s := Limits{ChunkChars: size, Overlap: size / 10, PerSegment: 1000, MaxChunks: 1000}.Build([]Segment{{KindUser, text}})
			for i, c := range s.Chunks {
				if !utf8.ValidString(c.Text) || !strings.Contains(text, c.Text) {
					t.Fatalf("size %d chunk %d is not a clean piece of the text: %q", size, i, c.Text[:min(12, len(c.Text))])
				}
			}
			if !strings.HasSuffix(text, s.Chunks[len(s.Chunks)-1].Text) {
				t.Fatalf("size %d: the end of the text is lost", size)
			}
		}
	}
}
