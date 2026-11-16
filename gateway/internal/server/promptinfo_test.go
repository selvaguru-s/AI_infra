package server

import "testing"

func TestPromptInfoChat(t *testing.T) {
	a := `{"model":"gpt-5","max_tokens":300,"messages":[{"role":"system","content":"You tag tickets."},{"role":"user","content":"My card was charged twice"}]}`
	// same prompt, different key order and whitespace, different model and settings
	b := `{ "messages": [ {"content":"You tag tickets.", "role":"system"}, {"content":"My card was charged twice","role":"user"} ], "model":"gpt-5-mini", "temperature":0 }`
	c := `{"model":"gpt-5","messages":[{"role":"system","content":"You tag tickets."},{"role":"user","content":"Where is my parcel?"}]}`
	sa, pa, ma := promptInfo("chat", []byte(a))
	sb, pb, mb := promptInfo("chat", []byte(b))
	sc, pc, _ := promptInfo("chat", []byte(c))
	if len(sa) != 32 || len(pa) != 32 {
		t.Fatalf("128-bit hex hashes: %q %q", sa, pa)
	}
	if sa != sb || pa != pb {
		t.Fatal("formatting, key order and model must not change the hashes")
	}
	if sa != sc || pa == pc {
		t.Fatal("same system prompt, different conversation")
	}
	if ma != 300 || mb != 0 {
		t.Fatalf("max tokens %d %d", ma, mb)
	}
	if _, _, m := promptInfo("chat", []byte(`{"max_completion_tokens":50,"max_tokens":9,"messages":[]}`)); m != 50 {
		t.Fatalf("max_completion_tokens wins: %d", m)
	}
	if s, p, _ := promptInfo("chat", []byte(`{"messages":[{"role":"user","content":"hi"}]}`)); s != "" || p == "" {
		t.Fatal("no system prompt: empty system hash, prompt hash still set")
	}
	if s, _, _ := promptInfo("chat", []byte(`{"messages":[{"role":"developer","content":"Be brief"},{"role":"user","content":"hi"}]}`)); s == "" {
		t.Fatal("developer messages count as the system prompt")
	}
}

func TestPromptInfoOtherAPIs(t *testing.T) {
	s, p, m := promptInfo("messages", []byte(`{"model":"claude","system":"You tag tickets.","max_tokens":1024,"messages":[{"role":"user","content":"x"}]}`))
	if s == "" || p == "" || m != 1024 {
		t.Fatal("messages api", s, p, m)
	}
	s2, _, _ := promptInfo("chat", []byte(`{"messages":[{"role":"system","content":"You tag tickets."}]}`))
	if s == s2 {
		t.Fatal("hashes are namespaced per API format")
	}
	s, p, m = promptInfo("responses", []byte(`{"instructions":"Be brief","input":"hello","max_output_tokens":64}`))
	if s == "" || p == "" || m != 64 {
		t.Fatal("responses api", s, p, m)
	}
	s, p, m = promptInfo("embeddings", []byte(`{"input":["a","b"]}`))
	if s != "" || p == "" || m != 0 {
		t.Fatal("embeddings", s, p, m)
	}
	for _, bad := range []string{`not json`, `{"max_tokens":-5,"messages":[]}`, `{"max_tokens":1.5,"messages":[]}`, `{"max_tokens":"9","messages":[]}`} {
		if _, _, m := promptInfo("chat", []byte(bad)); m != 0 {
			t.Fatalf("%s -> %d", bad, m)
		}
	}
	if _, _, m := promptInfo("chat", []byte(`{"max_tokens":1e12,"messages":[]}`)); m != 4294967295 {
		t.Fatalf("clamped to UInt32: %d", m)
	}
	if s, p, _ := promptInfo("count_tokens", []byte(`{}`)); s != "" || p != "" {
		t.Fatal("unknown api: nothing")
	}
}
