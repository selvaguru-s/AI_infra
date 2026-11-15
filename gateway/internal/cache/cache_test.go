package cache

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func key(t *testing.T, org, proj, ep, model, body string) string {
	t.Helper()
	k, err := Key(org, proj, ep, model, []byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestKeyIgnoresWhatDoesNotChangeTheAnswer(t *testing.T) {
	base := key(t, "o", "p", "chat", "gpt-5", `{"model":"gpt-5","temperature":0,"messages":[{"role":"user","content":"hi"}]}`)
	same := map[string]string{
		"different key order":     `{"messages":[{"content":"hi","role":"user"}],"temperature":0,"model":"gpt-5"}`,
		"stream flag":             `{"model":"gpt-5","temperature":0,"stream":true,"messages":[{"role":"user","content":"hi"}]}`,
		"stream_options":          `{"model":"gpt-5","temperature":0,"stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"hi"}]}`,
		"user / metadata / store": `{"model":"gpt-5","temperature":0,"user":"u1","metadata":{"a":1},"store":false,"messages":[{"role":"user","content":"hi"}]}`,
		"whitespace":              "{ \"model\" : \"gpt-5\",\n \"temperature\":0, \"messages\":[ {\"role\":\"user\",\"content\":\"hi\"} ] }",
		"an alias in the body":    `{"model":"gpt-5-alias","temperature":0,"messages":[{"role":"user","content":"hi"}]}`,
	}
	for name, body := range same {
		if got := key(t, "o", "p", "chat", "gpt-5", body); got != base {
			t.Errorf("%s must share the entry", name)
		}
	}
	different := map[string]struct{ ep, model, body string }{
		"another message":       {"chat", "gpt-5", `{"model":"gpt-5","temperature":0,"messages":[{"role":"user","content":"hello"}]}`},
		"another temperature":   {"chat", "gpt-5", `{"model":"gpt-5","temperature":0.5,"messages":[{"role":"user","content":"hi"}]}`},
		"another max_tokens":    {"chat", "gpt-5", `{"model":"gpt-5","temperature":0,"max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`},
		"another model":         {"chat", "gpt-5-mini", `{"model":"gpt-5","temperature":0,"messages":[{"role":"user","content":"hi"}]}`},
		"another endpoint":      {"messages", "gpt-5", `{"model":"gpt-5","temperature":0,"messages":[{"role":"user","content":"hi"}]}`},
		"message order matters": {"chat", "gpt-5", `{"model":"gpt-5","temperature":0,"messages":[{"role":"assistant","content":"x"},{"role":"user","content":"hi"}]}`},
		"a system prompt":       {"chat", "gpt-5", `{"model":"gpt-5","temperature":0,"messages":[{"role":"system","content":"s"},{"role":"user","content":"hi"}]}`},
		"an extra parameter":    {"chat", "gpt-5", `{"model":"gpt-5","temperature":0,"seed":7,"messages":[{"role":"user","content":"hi"}]}`},
	}
	for name, c := range different {
		if got := key(t, "o", "p", c.ep, c.model, c.body); got == base {
			t.Errorf("%s must NOT share the entry", name)
		}
	}
}

func TestKeyIsNamespacedByOrgAndProject(t *testing.T) {
	body := `{"model":"m","messages":[{"role":"user","content":"same question"}]}`
	a := key(t, "org-A", "proj-1", "chat", "m", body)
	if a == key(t, "org-B", "proj-1", "chat", "m", body) || a == key(t, "org-A", "proj-2", "chat", "m", body) {
		t.Fatal("tenants and projects never share entries")
	}
	if !strings.HasPrefix(a, Prefix("org-A", "proj-1")) {
		t.Fatalf("%s", a)
	}
	// a prefix of one tenant's id cannot be confused with another's
	if strings.HasPrefix(key(t, "org-AB", "proj-1", "chat", "m", body), Prefix("org-A", "proj-1")) {
		t.Fatal("the namespace separator prevents prefix collisions between ids")
	}
}

func TestKeyKeepsNumbersExactlyAndRejectsNonObjects(t *testing.T) {
	a := key(t, "o", "p", "c", "m", `{"seed":12345678901234567890,"temperature":0}`)
	b := key(t, "o", "p", "c", "m", `{"seed":12345678901234567891,"temperature":0}`)
	if a == b {
		t.Fatal("big integers must not be rounded together (that would serve wrong answers)")
	}
	for _, bad := range []string{``, `[1]`, `"x"`, `null`, `{`} {
		if _, err := Key("o", "p", "c", "m", []byte(bad)); err == nil {
			t.Errorf("%q should be refused", bad)
		}
	}
}

func setup(t *testing.T) (*Redis, *miniredis.Miniredis) {
	mr := miniredis.RunT(t)
	return NewRedis(redis.NewClient(&redis.Options{Addr: mr.Addr()})), mr
}

func TestStoreRoundTripTTLAndMiss(t *testing.T) {
	r, mr := setup(t)
	ctx := context.Background()
	if e, err := r.Get(ctx, "gw:cache:o:p:x"); e != nil || err != nil {
		t.Fatalf("miss: %v %v", e, err)
	}
	in := &Entry{Body: `{"id":"x"}`, Model: "gpt-5", Provider: "openai", PromptTokens: 10, CompletionTokens: 5, CostUSD: 0.00007, CreatedAt: time.Unix(1_700_000_000, 0).UTC()}
	if err := r.Set(ctx, "gw:cache:o:p:x", in, time.Hour); err != nil {
		t.Fatal(err)
	}
	out, err := r.Get(ctx, "gw:cache:o:p:x")
	if err != nil || out == nil || out.Body != in.Body || out.Model != "gpt-5" || out.CostUSD != 0.00007 || out.PromptTokens != 10 || !out.CreatedAt.Equal(in.CreatedAt) {
		t.Fatalf("%+v %v", out, err)
	}
	if ttl := mr.TTL("gw:cache:o:p:x"); ttl < 59*time.Minute || ttl > time.Hour {
		t.Fatalf("ttl %v", ttl)
	}
	mr.FastForward(61 * time.Minute)
	if e, _ := r.Get(ctx, "gw:cache:o:p:x"); e != nil {
		t.Fatal("entries expire")
	}
	mr.Set("gw:cache:o:p:corrupt", "not json")
	if e, err := r.Get(ctx, "gw:cache:o:p:corrupt"); e != nil || err != nil {
		t.Fatal("a corrupt entry is just a miss")
	}
}

func TestPurgeIsScopedToOneProject(t *testing.T) {
	r, mr := setup(t)
	ctx := context.Background()
	for _, k := range []string{Prefix("o", "p") + "a", Prefix("o", "p") + "b", Prefix("o", "p2") + "a", Prefix("o2", "p") + "a", "gw:key:unrelated"} {
		mr.Set(k, "{}")
	}
	n, err := r.Purge(ctx, "o", "p")
	if err != nil || n != 2 {
		t.Fatalf("%d %v", n, err)
	}
	for _, k := range []string{Prefix("o", "p2") + "a", Prefix("o2", "p") + "a", "gw:key:unrelated"} {
		if !mr.Exists(k) {
			t.Errorf("%s must survive", k)
		}
	}
	for _, bad := range [][2]string{{"", "p"}, {"o", ""}, {"*", "p"}, {"o", "p*"}} {
		if _, err := r.Purge(ctx, bad[0], bad[1]); err == nil {
			t.Errorf("purge %v must be refused (no wildcards, no empty scope)", bad)
		}
	}
}

func TestRedisFailureIsReported(t *testing.T) {
	r, mr := setup(t)
	mr.Close()
	if _, err := r.Get(context.Background(), "k"); err == nil {
		t.Fatal("callers decide the policy (treat as a miss)")
	}
	if err := r.Set(context.Background(), "k", &Entry{}, time.Minute); err == nil {
		t.Fatal("set reports too")
	}
}
