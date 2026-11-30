package guard

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

func pol(entries map[string]keystore.GuardrailPolicy) *keystore.SecurityPolicy {
	return &keystore.SecurityPolicy{Guardrails: entries}
}

func g(mode, stage string) keystore.GuardrailPolicy {
	return keystore.GuardrailPolicy{Mode: mode, Fail: "open", Stage: stage}
}

func TestModesForFollowsTheStageAndOnlyKnowsRuleGuardrails(t *testing.T) {
	p := pol(map[string]keystore.GuardrailPolicy{"secrets": g("block", "in"), "pii": g("flag", "both"), "injection": g("block", "in"), "harm": g("flag", "both")})
	if m := ModesFor(p, In); m["secrets"] != "block" || m["pii"] != "flag" || len(m) != 2 {
		t.Fatalf("in: %v (a guardrail the rules cannot check is not listed)", m)
	}
	if m := ModesFor(p, Out); m["pii"] != "flag" || len(m) != 1 {
		t.Fatalf("out: %v (secrets only looks at prompts)", m)
	}
	if ModesFor(nil, In) != nil || ModesFor(pol(nil), In) != nil {
		t.Fatal("no policy, nothing to do")
	}
	if !ModesFor(p, In).Inline() || ModesFor(p, Out).Inline() || !ModesFor(p, Out).Watching() {
		t.Fatal("inline means mask or block; watching means flag")
	}
}

func TestRunMasksOnlyWhatIsInMaskModeAndCountsEverything(t *testing.T) {
	r := NewRun(Modes{Secrets: Mask, PII: Flag}, In)
	got := r.Text("key sk-abcdefghijklmnopqrstuvwx and mail ana@example.com")
	if strings.Contains(got, "sk-abc") || !strings.Contains(got, "ana@example.com") || !r.Changed {
		t.Fatalf("secrets hidden, personal data left (flag): %q", got)
	}
	vs := r.Verdicts(0.4)
	if len(vs) != 2 || vs[0].Guardrail != PII || vs[0].Label != "email" || vs[0].Action != Flag || vs[1].Guardrail != Secrets || vs[1].Action != Mask {
		t.Fatalf("verdicts: %+v", vs)
	}
	if vs[0].Source != SourceRules || vs[0].Stage != In || vs[0].Count != 1 || vs[0].Score != 1 || vs[0].LatencyMS != 0.4 {
		t.Fatalf("verdict fields: %+v", vs[0])
	}
	for _, v := range vs {
		b, _ := json.Marshal(v)
		if strings.Contains(string(b), "ana@") || strings.Contains(string(b), "sk-abc") {
			t.Fatalf("a verdict must never carry the matched text: %s", b)
		}
	}
}

func TestRunIgnoresGuardrailsThatAreOff(t *testing.T) {
	r := NewRun(Modes{Secrets: Block}, In) // pii is not in the map: it is off
	r.Text("mail ana@example.com")
	if vs := r.Verdicts(0); len(vs) != 0 || r.Changed {
		t.Fatalf("personal data is not watched here: %+v", vs)
	}
	if NewRun(nil, In).Text("sk-abcdefghijklmnopqrstuvwx") != "sk-abcdefghijklmnopqrstuvwx" {
		t.Fatal("no modes: text untouched")
	}
}

func TestBlockedCapFlagsSummary(t *testing.T) {
	r := NewRun(Modes{Secrets: Block, PII: Flag}, Out)
	r.Text("sk-abcdefghijklmnopqrstuvwx ana@example.com ben@example.com")
	vs := r.Verdicts(0)
	if !Blocked(vs) {
		t.Fatal("secrets in block mode block")
	}
	if got := Summary(vs, Block); got != "secrets (secret)" {
		t.Fatalf("summary of what blocked: %q", got)
	}
	if got := Summary(vs, ""); got != "secrets (secret), personal data (email)" {
		t.Fatalf("summary of everything: %q", got)
	}
	if got := Flags(vs); got != "pii:flag:out,secrets:block:out" {
		t.Fatalf("flags: %q", got)
	}
	capped := Cap(append([]reqlog.Verdict(nil), vs...), Flag)
	if Blocked(capped) {
		t.Fatal("a stream cannot be blocked inline: block is lowered to flag")
	}
	if Cap(nil, Flag) != nil {
		t.Fatal("nothing to cap")
	}
}

func collectAll(api, body string) (string, error) {
	var seen []string
	_, err := WalkRequest(api, []byte(body), func(s string) string { seen = append(seen, s); return s })
	return strings.Join(seen, "|"), err
}

func TestWalkRequestSeesOnlyWhatAPersonOrAToolWrote(t *testing.T) {
	cases := []struct{ name, api, body, want string }{
		{"chat", APIChat, `{"model":"m","messages":[{"role":"system","content":"SYS support@x.com"},{"role":"user","content":"U1"},
			{"role":"assistant","content":"A1 old answer"},{"role":"user","content":[{"type":"text","text":"U2"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]},
			{"role":"tool","tool_call_id":"c1","content":"TOOL"},{"role":"developer","content":"DEV"}],"tools":[{"type":"function","function":{"description":"TOOLDEF"}}]}`, "U1|U2|TOOL"},
		{"messages", APIMessages, `{"model":"m","system":"SYS","messages":[{"role":"user","content":"U1"},{"role":"assistant","content":[{"type":"text","text":"A"}]},
			{"role":"user","content":[{"type":"text","text":"U2"},{"type":"tool_result","tool_use_id":"t","content":"RES"},{"type":"tool_result","tool_use_id":"u","content":[{"type":"text","text":"RES2"}]}]}]}`, "U1|U2|RES|RES2"},
		{"responses string", APIResponses, `{"model":"m","instructions":"SYS","input":"hello U"}`, "hello U"},
		{"responses items", APIResponses, `{"model":"m","instructions":"SYS","input":[{"role":"user","content":[{"type":"input_text","text":"U1"},{"type":"input_image","image_url":"x"}]},
			{"role":"assistant","content":[{"type":"output_text","text":"A"}]},{"type":"function_call_output","call_id":"c","output":"OUT"},{"role":"developer","content":"DEV"}]}`, "U1|OUT"},
	}
	for _, c := range cases {
		got, err := collectAll(c.api, c.body)
		if err != nil || got != c.want {
			t.Errorf("%s: got %q (%v), want %q", c.name, got, err, c.want)
		}
	}
}

func TestWalkRequestRewritesOnlyThoseStringsAndKeepsTheRest(t *testing.T) {
	body := `{"model":"gpt-5","temperature":0.7,"max_tokens":50,"messages":[{"role":"system","content":"keep support@x.com"},{"role":"user","content":"mail ana@example.com"},{"role":"user","content":[{"type":"text","text":"and ben@example.com"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]}`
	out, err := WalkRequest(APIChat, []byte(body), func(s string) string { return strings.ReplaceAll(s, "@example.com", "@[X]") })
	if err != nil || out == nil {
		t.Fatalf("%v %s", err, out)
	}
	var v map[string]any
	if json.Unmarshal(out, &v) != nil {
		t.Fatalf("not json: %s", out)
	}
	s := string(out)
	for _, want := range []string{`"keep support@x.com"`, `"mail ana@[X]"`, `"and ben@[X]"`, `"temperature":0.7`, `"max_tokens":50`, `data:image/png;base64,AAAA`} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %s in %s", want, s)
		}
	}
	if strings.Contains(s, `&`) || strings.Contains(s, `<`) {
		t.Errorf("html escaping must stay off: %s", s)
	}
	if o, err := WalkRequest(APIChat, []byte(body), func(s string) string { return s }); err != nil || o != nil {
		t.Errorf("nothing changed: nil body so the caller keeps its bytes (%v)", err)
	}
}

func TestWalkRequestBadInput(t *testing.T) {
	for _, c := range []struct{ api, body string }{{APIChat, `not json`}, {APIChat, `[]`}, {APIChat, `{"a":1} {"b":2}`}, {"embeddings", `{"input":"x"}`}} {
		if _, err := WalkRequest(c.api, []byte(c.body), func(s string) string { return s }); err == nil {
			t.Errorf("%s %q should be an error", c.api, c.body)
		}
	}
	if got, _ := collectAll(APIChat, `{"messages":"nope"}`); got != "" {
		t.Errorf("an odd shape sees nothing: %q", got)
	}
}

func TestRequestTextAndRewriteWithRealRules(t *testing.T) {
	body := `{"model":"m","messages":[{"role":"system","content":"mail support@x.com"},{"role":"user","content":"my key is sk-abcdefghijklmnopqrstuvwx"}]}`
	if got := RequestText(APIChat, []byte(body)); got != "my key is sk-abcdefghijklmnopqrstuvwx" {
		t.Fatalf("%q", got)
	}
	r := NewRun(Modes{Secrets: Mask, PII: Mask}, In)
	out, err := WalkRequest(APIChat, []byte(body), r.Text)
	if err != nil || !strings.Contains(string(out), "my key is [SECRET]") || !strings.Contains(string(out), "support@x.com") || strings.Contains(string(out), "sk-abc") {
		t.Fatalf("%v %s", err, out)
	}
	if vs := r.Verdicts(0); len(vs) != 1 || vs[0].Label != "secret" {
		t.Fatalf("the system prompt's email is not checked: %+v", vs)
	}
}

func TestChatAnswerWalkAndAnswerText(t *testing.T) {
	ans := `{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"write to ana@example.com"}},{"index":1,"message":{"role":"assistant","content":[{"type":"text","text":"or ben@example.com"}]}}],"usage":{"prompt_tokens":1}}`
	r := NewRun(Modes{PII: Mask}, Out)
	out, err := WalkChatAnswer([]byte(ans), r.Text)
	if err != nil || strings.Contains(string(out), "@example.com") || !strings.Contains(string(out), "write to [EMAIL]") || !strings.Contains(string(out), `"id":"chatcmpl-1"`) || !strings.Contains(string(out), `"prompt_tokens":1`) {
		t.Fatalf("%v %s", err, out)
	}
	if vs := r.Verdicts(0); len(vs) != 1 || vs[0].Count != 2 {
		t.Fatalf("%+v", vs)
	}
	if got := AnswerText(APIChat, false, []byte(ans)); got != "write to ana@example.com\nor ben@example.com" {
		t.Fatalf("%q", got)
	}
	if got := AnswerText(APIMessages, false, []byte(`{"content":[{"type":"text","text":"hi"},{"type":"tool_use","name":"x"},{"type":"text","text":"there"}]}`)); got != "hi\nthere" {
		t.Fatalf("%q", got)
	}
	if got := AnswerText(APIResponses, false, []byte(`{"output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":"done"}]}]}`)); got != "done" {
		t.Fatalf("%q", got)
	}
	if AnswerText(APIChat, false, []byte(`junk`)) != "" {
		t.Fatal("junk gives nothing")
	}
}

func TestStreamText(t *testing.T) {
	chat := "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"mail ana@\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"example.com\"}}]}\n\ndata: {\"choices\":[],\"usage\":{}}\n\ndata: [DONE]\n\n"
	if got := AnswerText(APIChat, true, []byte(chat)); got != "mail ana@example.com" {
		t.Fatalf("chat: %q", got)
	}
	msgs := "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi \"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"there\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	if got := AnswerText(APIMessages, true, []byte(msgs)); got != "hi there" {
		t.Fatalf("messages: %q", got)
	}
	resp := "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"he\"}\n\nevent: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"llo\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n"
	if got := AnswerText(APIResponses, true, []byte(resp)); got != "hello" {
		t.Fatalf("responses: %q", got)
	}
}
