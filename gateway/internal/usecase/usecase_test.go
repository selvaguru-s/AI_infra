package usecase

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/mockembed"
)

// mockEmb embeds with the mock LLM's hashed bag-of-words model (see internal/mockembed): NOT a language model.
type mockEmb struct {
	calls, texts int64
	down         bool
}

func (m *mockEmb) Embed(_ context.Context, texts []string) ([][]float32, bool) {
	atomic.AddInt64(&m.calls, 1)
	atomic.AddInt64(&m.texts, int64(len(texts)))
	if m.down {
		return nil, false
	}
	out := make([][]float32, len(texts))
	for i, t := range texts {
		out[i] = mockembed.Vector(t, 512)
	}
	return out, true
}
func (m *mockEmb) Fingerprint() string { return "mock:512" }

func chat(user string, extra string) Input {
	body := fmt.Sprintf(`{"model":"x","messages":[{"role":"system","content":"You are helpful."},{"role":"user","content":%q}]%s}`, user, extra)
	return InputFromChat([]byte(body))
}

// ---- seed integrity

func TestSeedSetIsWellFormed(t *testing.T) {
	var s seedFile
	if err := json.Unmarshal(seedJSON, &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Labels) != 9 || s.Version == "" {
		t.Fatalf("9 task types: %d", len(s.Labels))
	}
	seen := map[string]string{}
	for label, ps := range s.Labels {
		if len(ps) != 30 {
			t.Errorf("%s has %d seed prompts, want 30", label, len(ps))
		}
		for _, p := range ps {
			if strings.TrimSpace(p) == "" || len(p) > 300 {
				t.Errorf("%s: bad prompt %q", label, p)
			}
			if other, dup := seen[p]; dup {
				t.Errorf("%q appears under %s and %s", p, label, other)
			}
			seen[p] = label
		}
	}
	// nothing from the held-out set may leak into the seed set, or the accuracy number would be meaningless
	b, _ := os.ReadFile("testdata/heldout.json")
	var h struct{ Labels map[string][]string }
	_ = json.Unmarshal(b, &h)
	for label, ps := range h.Labels {
		if len(ps) != 10 {
			t.Errorf("held-out %s has %d prompts, want 10", label, len(ps))
		}
		for _, p := range ps {
			if _, leak := seen[p]; leak {
				t.Errorf("held-out prompt is also a seed prompt: %q", p)
			}
		}
	}
	if len(Labels()) != 9 {
		t.Fatal("Labels()")
	}
}

// ---- rules

func TestRulesComeFirstAndCostNothing(t *testing.T) {
	emb := &mockEmb{}
	c := &Classifier{Embedder: emb}
	cases := map[string]struct {
		in   Input
		want string
	}{
		"tools":           {chat("What is the weather in Paris?", `,"tools":[{"type":"function","function":{"name":"w"}}]`), ToolUse},
		"legacy function": {chat("hi", `,"functions":[{"name":"f"}]`), ToolUse},
		"json mode":       {chat("Extract the name", `,"response_format":{"type":"json_object"}`), Extraction},
		"json schema":     {chat("anything", `,"response_format":{"type":"json_schema","json_schema":{}}`), Extraction},
		"image": {InputFromChat([]byte(`{"messages":[{"role":"user","content":[{"type":"text","text":"What is in this picture?"},{"type":"image_url","image_url":{"url":"x"}}]}]}`)), Vision},
	}
	for name, tc := range cases {
		r := c.Classify(context.Background(), tc.in)
		if r.UseCase != tc.want || r.Source != "rule" || r.Confidence != 1 {
			t.Errorf("%s: %+v want %s", name, r, tc.want)
		}
	}
	if emb.calls != 0 {
		t.Fatal("rules must not call the embedder")
	}
	// tools win over everything else
	r := c.Classify(context.Background(), chat("Translate this", `,"tools":[{"type":"function"}],"response_format":{"type":"json_object"}`))
	if r.UseCase != ToolUse {
		t.Fatal(r)
	}
	if r := c.Classify(context.Background(), chat("Write a poem", `,"response_format":{"type":"text"}`)); r.Source == "rule" {
		t.Fatal("response_format text is not extraction")
	}
}

// ---- accuracy on the held-out set

func TestHeldOutAccuracyWithTheMockEmbedder(t *testing.T) {
	b, err := os.ReadFile("testdata/heldout.json")
	if err != nil {
		t.Fatal(err)
	}
	var h struct{ Labels map[string][]string }
	if err := json.Unmarshal(b, &h); err != nil {
		t.Fatal(err)
	}
	c := &Classifier{Embedder: &mockEmb{}}
	correct, wrong, other, total := 0, 0, 0, 0
	per := map[string][3]int{}
	conf := map[string]map[string]int{}
	for label, prompts := range h.Labels {
		for _, p := range prompts {
			r := c.Classify(context.Background(), Input{User: p, Text: p, Turns: 1})
			total++
			x := per[label]
			switch {
			case r.UseCase == label:
				correct++
				x[0]++
			case r.UseCase == Other:
				other++
				x[2]++
			default:
				wrong++
				x[1]++
				if conf[label] == nil {
					conf[label] = map[string]int{}
				}
				conf[label][r.UseCase]++
			}
			per[label] = x
		}
	}
	labels := make([]string, 0, len(per))
	for l := range per {
		labels = append(labels, l)
	}
	sort.Strings(labels)
	for _, l := range labels {
		t.Logf("  %-15s correct %2d  wrong %2d  other %2d   wrongly labelled as %v", l, per[l][0], per[l][1], per[l][2], conf[l])
	}
	precision := float64(correct) / float64(correct+wrong)
	t.Logf("HELD-OUT (90 prompts the seed set never saw), MOCK embedder (hashed bag of words, NOT a language model): correct %d (%.1f%%), wrong %d (%.1f%%), abstained as other %d (%.1f%%); precision among labelled %.1f%%",
		correct, float64(correct)*100/float64(total), wrong, float64(wrong)*100/float64(total), other, float64(other)*100/float64(total), precision*100)
	if float64(correct)/float64(total) < 0.60 || precision < 0.80 {
		t.Fatalf("held-out quality fell (correct %.1f%% of all, precision %.1f%%; floors 60%% and 80%%): the seed set or the classifier regressed", float64(correct)*100/float64(total), precision*100)
	}
}

// ---- centroid cache, result cache, resilience

func TestCentroidsAreComputedOnceAndSharedThroughRedis(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	e1 := &mockEmb{}
	c1 := &Classifier{Embedder: e1, RDB: rdb}
	r := c1.Classify(context.Background(), Input{User: "Translate this paragraph into French.", Turns: 1})
	if r.UseCase != "translation" || r.Source != "centroid" {
		t.Fatalf("%+v", r)
	}
	seedCalls := e1.calls
	if seedCalls < 9 { // one batch per task type, plus the request itself
		t.Fatalf("the seed set is embedded once per task type: %d calls", seedCalls)
	}
	c1.Classify(context.Background(), Input{User: "Summarize this report.", Turns: 1})
	if e1.calls != seedCalls+1 {
		t.Fatalf("the second request costs one embedding, not the seed set again: %d -> %d", seedCalls, e1.calls)
	}
	// a second gateway instance reads the centroids from Redis: only the request is embedded
	e2 := &mockEmb{}
	c2 := &Classifier{Embedder: e2, RDB: rdb}
	r2 := c2.Classify(context.Background(), Input{User: "Write a Python function that sorts a list.", Turns: 1})
	if r2.UseCase != "code" || e2.calls != 1 || e2.texts != 1 {
		t.Fatalf("centroids from Redis: %+v calls %d texts %d", r2, e2.calls, e2.texts)
	}
	// centroids made by another embedding model are never reused
	e3 := &fpEmb{mockEmb: &mockEmb{}, fp: "other-model:512"}
	c3 := &Classifier{Embedder: e3, RDB: rdb}
	c3.Classify(context.Background(), Input{User: "Summarize this.", Turns: 1})
	if e3.calls < 9 {
		t.Fatal("a different embedding model must rebuild the centroids")
	}
}

type fpEmb struct {
	*mockEmb
	fp string
}

func (f *fpEmb) Fingerprint() string { return f.fp }

func TestTheLabelIsCachedBySystemPrompt(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	emb := &mockEmb{}
	c := &Classifier{Embedder: emb, RDB: rdb}
	in := Input{OrgID: "org-1", SystemHash: "abc123", User: "Translate this sentence into Spanish.", Turns: 2}
	first := c.Classify(context.Background(), in)
	if first.UseCase != "translation" || first.Source != "centroid" {
		t.Fatalf("%+v", first)
	}
	calls := emb.calls
	// the same agent (same system prompt), a different user message: the cached label is reused with no embedding
	second := c.Classify(context.Background(), Input{OrgID: "org-1", SystemHash: "abc123", User: "Bonjour, j'ai une question tres longue sur autre chose", Turns: 2})
	if second.UseCase != "translation" || second.Source != "cache" || emb.calls != calls {
		t.Fatalf("cache hit: %+v calls %d -> %d", second, calls, emb.calls)
	}
	if second.Language != "fr" {
		t.Fatalf("language is still worked out per request: %q", second.Language)
	}
	// another org with the same system hash never sees it, and neither does a request without a system prompt
	other := c.Classify(context.Background(), Input{OrgID: "org-2", SystemHash: "abc123", User: "Write a Python function.", Turns: 1})
	if other.Source == "cache" || other.UseCase != "code" {
		t.Fatalf("the cache is per organization: %+v", other)
	}
	none := c.Classify(context.Background(), Input{OrgID: "org-1", User: "Write a Python function.", Turns: 1})
	if none.Source == "cache" {
		t.Fatal("no system hash, no cache")
	}
	// rules still beat the cache
	if r := c.Classify(context.Background(), Input{OrgID: "org-1", SystemHash: "abc123", User: "x", HasTools: true}); r.UseCase != ToolUse {
		t.Fatal(r)
	}
}

func TestWeakMatchesAndEmptyInputAreOther(t *testing.T) {
	c := &Classifier{Embedder: &mockEmb{}}
	if r := c.Classify(context.Background(), Input{User: "zxqv wplk mnbt qqqq", Turns: 1}); r.UseCase != Other {
		t.Fatalf("gibberish: %+v", r)
	}
	if r := c.Classify(context.Background(), Input{Turns: 1}); r.UseCase != Other {
		t.Fatalf("no user text: %+v", r)
	}
}

func TestEmbeddingFailureNeverBreaksClassification(t *testing.T) {
	down := &mockEmb{down: true}
	c := &Classifier{Embedder: down}
	r := c.Classify(context.Background(), Input{User: "Translate this.", Turns: 1, Text: "Translate this."})
	if r.UseCase != Unavailable || r.Difficulty < 1 || r.Language == "" {
		t.Fatalf("unavailable, but difficulty and language still work: %+v", r)
	}
	if r := (&Classifier{}).Classify(context.Background(), Input{User: "x", Turns: 1}); r.UseCase != Unavailable {
		t.Fatal("no embedder: unavailable")
	}
	// rules still work without any embedder
	if r := (&Classifier{}).Classify(context.Background(), Input{HasTools: true}); r.UseCase != ToolUse {
		t.Fatal("rules need no embedder")
	}
}

// ---- difficulty and language

func TestDifficulty(t *testing.T) {
	long := strings.Repeat("word ", 450)
	numbered := "Do all of these:\n1. first\n2. second\n3. third"
	for name, tc := range map[string]struct {
		in   Input
		want int
	}{
		"short question":   {Input{User: "What is the capital of France?", Turns: 1}, 1},
		"medium":           {Input{User: strings.Repeat("some words here ", 15), Turns: 1}, 2},
		"hard cue":         {Input{User: "Prove that the sum of two even numbers is even, step by step.", Turns: 1}, 2},
		"several cues":     {Input{User: "Compare and evaluate these trade-offs, justify your reasoning, and analyze the constraints.", Turns: 1}, 3},
		"long":             {Input{User: long, Turns: 1}, 4},
		"long and hard":    {Input{User: long + " Prove it step by step and analyze the trade-offs, compare and justify.", Turns: 8}, 5},
		"numbered":         {Input{User: numbered, Turns: 1}, 2},
		"code fence":       {Input{User: "Fix:\n```go\nfunc main() {}\n```", Turns: 1}, 2},
		"long conversation": {Input{User: "ok", Turns: 9}, 2},
		"empty":            {Input{}, 1},
	} {
		if got := Difficulty(tc.in); got != tc.want {
			t.Errorf("%s: difficulty %d want %d", name, got, tc.want)
		}
	}
}

func TestLanguage(t *testing.T) {
	for text, want := range map[string]string{
		"The quick brown fox jumps over the lazy dog and the cat is not here":            "en",
		"El perro de la casa no es el que vimos en la calle para el domingo":             "es",
		"Le chat est sur la table et il ne veut pas descendre pour nous":                 "fr",
		"Der Hund ist nicht in dem Haus und die Katze ist auch nicht da":                 "de",
		"O gato não está em casa e o cachorro foi para a rua com ele":                    "pt",
		"Il gatto non è in casa e il cane è andato con noi per la strada":                "it",
		"नमस्ते, आप कैसे हैं? मुझे आपकी मदद चाहिए":                                         "hi",
		"வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்":                                          "ta",
		"こんにちは、元気ですか。今日はいい天気ですね":                                                "ja",
		"你好，今天天气很好，我们一起去公园吧":                                                    "zh",
		"안녕하세요 오늘 날씨가 정말 좋네요":                                                    "ko",
		"Привет, как дела? Мне нужна твоя помощь":                                       "ru",
		"مرحبا كيف حالك اليوم":                                                         "ar",
		"":                                                                             "und",
		"ok":                                                                           "und",
		"func main() { x := 1 }":                                                       "und",
		"12345 67890":                                                                  "und",
	} {
		if got := Language(text); got != want {
			t.Errorf("%q -> %q want %q", text, got, want)
		}
	}
}

// ---- reading requests

func TestInputFromChat(t *testing.T) {
	in := InputFromChat([]byte(`{"messages":[{"role":"system","content":"S"},{"role":"user","content":"first"},{"role":"assistant","content":"a"},{"role":"user","content":[{"type":"text","text":"second"},{"type":"text","text":"part"}]}],"max_tokens":50,"max_completion_tokens":80}`))
	if in.User != "second\npart" || in.Turns != 4 || in.HasTools || in.HasImages || in.MaxTokens != 80 || !strings.Contains(in.Text, "first") || strings.Contains(in.Text, "S\n") {
		t.Fatalf("%+v", in)
	}
	if got := InputFromChat([]byte("not json")); got.User != "" || got.Turns != 0 {
		t.Fatalf("%+v", got)
	}
	big := InputFromChat([]byte(`{"messages":[{"role":"user","content":"` + strings.Repeat("x", 50000) + `"}]}`))
	if len(big.Text) > maxText {
		t.Fatal("the conversation text is bounded")
	}
}

func TestInputFromOtherAPIs(t *testing.T) {
	m := FromAPI("messages", []byte(`{"system":"S","max_tokens":99,"messages":[{"role":"user","content":[{"type":"text","text":"Translate this"},{"type":"image","source":{}}]},{"role":"assistant","content":"ok"},{"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":"42"}]}],"tools":[{"name":"t"}]}`))
	if m.User != "Translate this" || !m.HasImages || !m.HasTools || m.Turns != 3 || m.MaxTokens != 99 {
		t.Fatalf("anthropic messages: %+v", m)
	}
	r := FromAPI("responses", []byte(`{"input":"Summarize this article","text":{"format":{"type":"json_schema"}},"max_output_tokens":10}`))
	if r.User != "Summarize this article" || r.ResponseFormat != "json_schema" || r.MaxTokens != 10 || r.Turns != 1 {
		t.Fatalf("responses string input: %+v", r)
	}
	r2 := FromAPI("responses", []byte(`{"input":[{"role":"user","content":[{"type":"input_text","text":"What is in this?"},{"type":"input_image","image_url":"x"}]}],"tools":[{"type":"function"}]}`))
	if r2.User != "What is in this?" || !r2.HasImages || !r2.HasTools || r2.Turns != 1 {
		t.Fatalf("responses item input: %+v", r2)
	}
	if got := FromAPI("embeddings", []byte(`{}`)); got.User != "" || FromAPI("chat", []byte("nope")).Turns != 0 || FromAPI("messages", []byte("nope")).Turns != 0 || FromAPI("responses", []byte("nope")).Turns != 0 {
		t.Fatal("unknown API / bad JSON give an empty input")
	}
	// the same rules apply to every API
	c := &Classifier{Embedder: &mockEmb{}}
	if got := c.Classify(context.Background(), m); got.UseCase != ToolUse {
		t.Fatalf("%+v", got)
	}
	if got := c.Classify(context.Background(), r); got.UseCase != Extraction {
		t.Fatalf("%+v", got)
	}
}

func TestWarmBuildsTheCentroidsAheadOfTheFirstRequest(t *testing.T) {
	emb := &mockEmb{}
	c := &Classifier{Embedder: emb}
	if !c.Warm(context.Background()) || emb.calls < 9 {
		t.Fatalf("warm: calls %d", emb.calls)
	}
	before := emb.calls
	c.Classify(context.Background(), Input{User: "Write a poem about rain.", Turns: 1})
	if emb.calls != before+1 {
		t.Fatalf("the first request only embeds itself: %d -> %d", before, emb.calls)
	}
	if (&Classifier{}).Warm(context.Background()) || (&Classifier{Embedder: &mockEmb{down: true}}).Warm(context.Background()) {
		t.Fatal("no embedder / embedder down: not ready, and no panic")
	}
}
