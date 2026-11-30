package mask

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMaskTruePositives(t *testing.T) {
	cases := []struct {
		name, in, want string
		kind           string
	}{
		{"email", "write to jane.doe+tag@example.co.in please", "write to [EMAIL] please", KindEmail},
		{"email in angle brackets", "From: Bob <bob@corp.example.com>", "From: Bob <[EMAIL]>", KindEmail},
		{"card with spaces", "my card is 4111 1111 1111 1111 ok", "my card is [CARD] ok", KindCard},
		{"card with dashes", "4111-1111-1111-1111", "[CARD]", KindCard},
		{"card plain", "4111111111111111", "[CARD]", KindCard},
		{"amex 15", "3782 822463 10005", "[CARD]", KindCard}, // Luhn-valid test number, grouped 4-6-5
		{"iban", "pay to GB82 WEST 1234 5698 7654 32 today", "pay to [IBAN] today", KindIBAN},
		{"iban compact", "DE89370400440532013000", "[IBAN]", KindIBAN},
		{"ipv4", "server at 192.168.10.25 is down", "server at [IP] is down", KindIP},
		{"phone international", "call +91 98765 43210 now", "call [PHONE] now", KindPhone},
		{"phone international dashes", "+1-415-555-2671", "[PHONE]", KindPhone},
		{"phone us style", "ring (415) 555-2671 or 415-555-2671", "ring [PHONE] or [PHONE]", KindPhone},
		{"phone indian mobile", "mobile 9876543210", "mobile [PHONE]", KindPhone},
		{"phone indian mobile spaced", "mobile 98765 43210", "mobile [PHONE]", KindPhone},
		{"openai-style key", "key sk-proj-abcdEFGH1234567890abcdEFGH", "key [SECRET]", KindSecret},
		{"aws key", "AKIAIOSFODNN7EXAMPLE is mine", "[SECRET] is mine", KindSecret},
		{"github token", "token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "token [SECRET]", KindSecret},
		{"slack token", "xoxb-1234567890-abcdefghij", "[SECRET]", KindSecret},
		{"google key", "AIzaSyA-1234567890abcdefghijklmnopqrstu", "[SECRET]", KindSecret},
		{"gateway key", "use gw_live_ab12cd34ef56gh78", "use [SECRET]", KindSecret},
		{"bearer", "Authorization: Bearer abcdefghijklmnop1234567890", "Authorization: Bearer [SECRET]", KindSecret},
		{"jwt", "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r", "jwt [SECRET]", KindSecret},
		{"private key block", "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY----- after", "[SECRET] after", KindSecret},
		{"password assignment", "password: hunter2xx", "password: [SECRET]", KindSecret},
		{"api_key assignment", `{"api_key": "abc123def456"}`, `{"api_key": "[SECRET]"}`, KindSecret},
		{"env style", "export AZURE_OPENAI_API_KEY=9f8e7d6c5b4a39281706f5e4d3c2b1a0", "export AZURE_OPENAI_API_KEY=[SECRET]", KindSecret},
		{"32 hex azure key", "key 9f8e7d6c5b4a39281706f5e4d3c2b1a0 end", "key [SECRET] end", KindSecret},
	}
	for _, c := range cases {
		got, counts := Mask(c.in)
		if got != c.want {
			t.Errorf("%s: Mask(%q) = %q, want %q", c.name, c.in, got, c.want)
		}
		if counts[c.kind] == 0 {
			t.Errorf("%s: counts = %v, want %s > 0", c.name, counts, c.kind)
		}
	}
}

// Things that look a little like personal data but are not: they must come out unchanged.
func TestMaskLeavesLookAlikes(t *testing.T) {
	for _, in := range []string{
		"",
		"Hello, how can I help you today?",
		"Order #84215 shipped on 2026-11-26 at 10:45.",
		"Order number 12345678 and ticket ABC-123456.",
		"Total: 1,234.56 USD (about 99.5% of 1.2.3 users)",
		"The year 2026 and the number 4111111111111112 (bad Luhn)", // fails the card checksum
		"IBAN-like GB00 WEST 1234 5698 7654 32 with a wrong checksum",
		"call extension 5551234 or room 12-34",
		"max_tokens=4096 and token limit: 8k, tokens: 1000",
		"password policy requires 12 characters",
		"ask-me-anything-about-everything-you-want-to-know",
		"a task-management-system-overview-document",
		"mail me at the office (no address given)",
		"price 100000000000000000000 digits",               // 21 digits: not a card
		"phone 12345 67890 are two numbers, 5 digits each", // does not start with 6-9
		"0000 0000 0000 0000",                              // one repeated digit, not a card
		"+1 2",                                             // too short for a phone
		"https://example.com/path?x=1&y=2",
		"def f(a, b): return a@b", // a matrix product is not an email
	} {
		got, counts := Mask(in)
		if got != in || len(counts) != 0 {
			t.Errorf("Mask(%q) = %q %v, want it unchanged", in, got, counts)
		}
	}
}

func TestMaskVersionLikeIPIsMasked(t *testing.T) {
	got, c := Mask("Version 1.2.3.4-beta")
	if got != "Version [IP]-beta" || c[KindIP] != 1 {
		t.Fatalf("got %q %v", got, c)
	}
}

func TestMaskCountsAndNoDoubleMasking(t *testing.T) {
	in := "a@b.com, c@d.org and 4111 1111 1111 1111 from 10.0.0.1, key sk-abcdefghijklmnopqrstuvwx"
	got, c := Mask(in)
	want := "[EMAIL], [EMAIL] and [CARD] from [IP], key [SECRET]"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	if c[KindEmail] != 2 || c[KindCard] != 1 || c[KindIP] != 1 || c[KindSecret] != 1 || c.Total() != 5 {
		t.Fatalf("counts %v", c)
	}
	again, c2 := Mask(got)
	if again != got || len(c2) != 0 {
		t.Fatalf("masking twice changed the text: %q %v", again, c2)
	}
}

func TestMaskUnicodeAndMultiline(t *testing.T) {
	in := "नमस्ते, मेरा ईमेल ravi@example.in है।\nफोन: +91 98765 43210\n日本語のテキスト 4111-1111-1111-1111"
	got, _ := Mask(in)
	want := "नमस्ते, मेरा ईमेल [EMAIL] है।\nफोन: [PHONE]\n日本語のテキスト [CARD]"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestMaskJSONMessages(t *testing.T) {
	in := `[{"role":"system","content":"You help users of acme."},
	{"role":"user","content":[{"type":"text","text":"mail me at x@y.com"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo=AAAA"}}]},
	{"role":"assistant","content":"ok, key sk-abcdefghijklmnopqrstuvwx noted","tool_calls":[{"id":"call_1","function":{"name":"f","arguments":"{\"email\":\"q@r.io\"}"}}]},
	{"role":"user","content":"temperature 0.7 and n=3","n":3,"ok":true,"none":null}]`
	out, c, err := MaskJSON([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), "x@y.com") || strings.Contains(string(out), "sk-abc") || strings.Contains(string(out), "q@r.io") {
		t.Fatalf("not masked: %s", out)
	}
	if !strings.Contains(string(out), "data:image/png;base64,iVBORw0KGgo=AAAA") {
		t.Fatalf("an inline image must stay as it is: %s", out)
	}
	if c[KindEmail] != 2 || c[KindSecret] != 1 {
		t.Fatalf("counts %v", c)
	}
	var back []map[string]any // still valid JSON, same shape
	if err := json.Unmarshal(out, &back); err != nil || len(back) != 4 {
		t.Fatalf("output is not the same shape: %v %s", err, out)
	}
	if back[3]["n"].(float64) != 3 || back[3]["ok"] != true || back[3]["none"] != nil {
		t.Fatalf("non-string values changed: %v", back[3])
	}
	if strings.Contains(string(out), `<`) { // no HTML escaping of < > &
		t.Fatalf("html escaped: %s", out)
	}
}

func TestMaskJSONKeepsBigNumbersAndNoMatchesIsNil(t *testing.T) {
	out, c, err := MaskJSON([]byte(`{"id":12345678901234567890,"text":"hello <b>&</b>"}`))
	if err != nil || c != nil {
		t.Fatalf("%v %v", err, c)
	}
	if string(out) != `{"id":12345678901234567890,"text":"hello <b>&</b>"}` {
		t.Fatalf("got %s", out)
	}
}

func TestMaskJSONErrors(t *testing.T) {
	for _, in := range []string{``, `{`, `[1,2`, `{"a":1} {"b":2}`, `not json`} {
		if _, _, err := MaskJSON([]byte(in)); err == nil {
			t.Errorf("MaskJSON(%q): want an error", in)
		}
	}
}

func TestBasicSatisfiesMasker(t *testing.T) {
	var m Masker = Basic{}
	s, c := m.Mask("a@b.com")
	if s != "[EMAIL]" || c[KindEmail] != 1 {
		t.Fatalf("%q %v", s, c)
	}
	b, c, err := m.MaskJSON([]byte(`"a@b.com"`))
	if err != nil || string(b) != `"[EMAIL]"` || c[KindEmail] != 1 {
		t.Fatalf("%s %v %v", b, c, err)
	}
}

func TestLuhnAndIBANHelpers(t *testing.T) {
	for _, ok := range []string{"4111111111111111", "5500 0000 0000 0004", "378282246310005"} {
		if !validCard(ok) {
			t.Errorf("validCard(%q) = false", ok)
		}
	}
	for _, bad := range []string{"4111111111111112", "1234567890123", "0000000000000000", "411111111111"} {
		if validCard(bad) {
			t.Errorf("validCard(%q) = true", bad)
		}
	}
	if !validIBAN("GB82 WEST 1234 5698 7654 32") || !validIBAN("DE89370400440532013000") || validIBAN("GB00 WEST 1234 5698 7654 32") {
		t.Error("IBAN checksum wrong")
	}
}

// Whatever the surroundings, a secret that has a known shape never survives. The surroundings are random bytes that are not
// letters or digits (a secret glued to letters has no word boundary and is a different string).
func FuzzMaskNeverLeaks(f *testing.F) {
	for _, s := range []string{"", " ", "\n", "x y", "é", "\x00", "<>", "--"} {
		f.Add(s, s)
	}
	secrets := []string{
		"jane.doe@example.com", "sk-abcdefghijklmnopqrstuvwx", "AKIAIOSFODNN7EXAMPLE", "4111 1111 1111 1111",
		"ghp_abcdefghijklmnopqrstuvwxyz0123456789", "9f8e7d6c5b4a39281706f5e4d3c2b1a0", "192.168.10.25", "gw_live_ab12cd34ef56gh78",
	}
	f.Fuzz(func(t *testing.T, before, after string) {
		sep := func(s string) string { // keep only bytes that cannot glue to a secret
			var b strings.Builder
			for _, r := range s {
				if r == ' ' || r == '\n' || r == ',' || r == ';' || r == '"' || r == '<' || r == '>' || r == '(' || r == ')' {
					b.WriteRune(r)
				}
			}
			return b.String() + " "
		}
		pre, post := " "+sep(before), sep(after)
		for _, sec := range secrets {
			in := pre + sec + post
			out, c := Mask(in) // must not panic
			if strings.Contains(out, sec) {
				t.Fatalf("secret survived: in=%q out=%q", in, out)
			}
			if c.Total() == 0 {
				t.Fatalf("nothing counted for %q", in)
			}
		}
		// arbitrary text never panics and masking twice changes nothing
		out, _ := Mask(before + after)
		again, _ := Mask(out)
		if again != out {
			t.Fatalf("not stable: %q -> %q -> %q", before+after, out, again)
		}
	})
}

// 10 KB of ordinary text with a few things to mask in it.
func sample10KB() string {
	para := "The quick brown fox jumps over the lazy dog. Our order 84215 shipped on 2026-11-26 at 10:45; total 1,234.56 USD. " +
		"Please email support@example.com or call +91 98765 43210 about invoice INV-2026-0042. Token limit: 8k. "
	var b strings.Builder
	for b.Len() < 10*1024 {
		b.WriteString(para)
	}
	return b.String()[:10*1024]
}

func BenchmarkMask10KBWithMatches(b *testing.B) {
	s := sample10KB()
	b.SetBytes(int64(len(s)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		Mask(s)
	}
}

func BenchmarkMask10KBPlainText(b *testing.B) {
	s := strings.Repeat("The quick brown fox jumps over the lazy dog and keeps running through the forest. ", 130)[:10*1024]
	b.SetBytes(int64(len(s)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		Mask(s)
	}
}

// ---- Phase 4 G4: Aadhaar, PAN and selective masking

// aadhaarWith builds a valid Aadhaar number from 11 digits by finding the Verhoeff check digit.
func aadhaarWith(t *testing.T, base string) string {
	t.Helper()
	for c := 0; c <= 9; c++ {
		if n := base + string(rune('0'+c)); verhoeffValid(n) {
			return n
		}
	}
	t.Fatal("no check digit")
	return ""
}

func TestAadhaarNeedsAValidVerhoeffDigit(t *testing.T) {
	good := aadhaarWith(t, "23456789012")
	bad := good[:11] + string(rune('0'+(int(good[11]-'0')+1)%10))
	spaced := good[:4] + " " + good[4:8] + " " + good[8:]
	for _, c := range []struct{ in, want string }{
		{"my id is " + good + ".", "my id is [AADHAAR]."},
		{"id " + spaced + " ok", "id [AADHAAR] ok"},
		{"id " + good[:4] + "-" + good[4:8] + "-" + good[8:], "id [AADHAAR]"},
		{"not an id " + bad, "not an id " + bad},                   // wrong check digit: an order number, left alone
		{"starts with 1: " + aadhaarWith(t, "12345678901"), ""},    // checked below: first digit 0 or 1 is never Aadhaar
		{"all the same 222222222222", "all the same 222222222222"}, // one repeated digit
		{"a longer number " + good + "5", ""},                      // 13 digits are not an Aadhaar number (checked below)
	} {
		got, _ := Mask(c.in)
		if c.want == "" {
			if strings.Contains(got, "[AADHAAR]") {
				t.Errorf("%q must not be an Aadhaar number: %q", c.in, got)
			}
			continue
		}
		if got != c.want {
			t.Errorf("Mask(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if _, c := Mask("id " + good); c[KindAadhaar] != 1 || len(c) != 1 {
		t.Errorf("exactly one aadhaar finding, nothing else: %v", c)
	}
}

func TestPAN(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"PAN ABCPD1234E here", "PAN [PAN] here"},
		{"company AAACR5055K", "company [PAN]"},
		{"abcpd1234e lower case is not a PAN", "abcpd1234e lower case is not a PAN"},
		{"ABCXD1234E wrong holder letter", "ABCXD1234E wrong holder letter"},
		{"ABCPD12345 no check letter", "ABCPD12345 no check letter"},
		{"XABCPD1234E longer word", "XABCPD1234E longer word"},
	} {
		if got, _ := Mask(c.in); got != c.want {
			t.Errorf("Mask(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestMaskKindsReplacesOnlyTheChosenKindsAndCountsAll(t *testing.T) {
	in := "mail ana@example.com key sk-abcdefghijklmnopqrstuvwx pan ABCPD1234E and password=hunter2hunter2 again ana@example.com"
	all, call := Mask(in)
	onlySecrets, c1 := MaskKinds(in, func(k string) bool { return k == KindSecret })
	if strings.Contains(onlySecrets, "sk-abc") || strings.Contains(onlySecrets, "hunter2") || !strings.Contains(onlySecrets, "[SECRET]") {
		t.Errorf("secrets must be replaced: %q", onlySecrets)
	}
	if strings.Count(onlySecrets, "ana@example.com") != 2 || !strings.Contains(onlySecrets, "ABCPD1234E") {
		t.Errorf("personal data must be left exactly as it was: %q", onlySecrets)
	}
	if strings.Contains(onlySecrets, keepMark) {
		t.Errorf("no internal mark may leak: %q", onlySecrets)
	}
	for k, n := range call {
		if c1[k] != n {
			t.Errorf("counts must not depend on what is replaced: %s %d vs %d", k, c1[k], n)
		}
	}
	onlyPII, _ := MaskKinds(in, func(k string) bool { return k != KindSecret })
	if !strings.Contains(onlyPII, "sk-abcdefghijklmnopqrstuvwx") || !strings.Contains(onlyPII, "password=hunter2hunter2") || strings.Contains(onlyPII, "ana@example.com") || strings.Contains(onlyPII, "ABCPD1234E") {
		t.Errorf("only personal data replaced: %q", onlyPII)
	}
	none, c3 := MaskKinds(in, func(string) bool { return false })
	if none != in || c3.Total() != call.Total() {
		t.Errorf("replacing nothing returns the text unchanged: %q", none)
	}
	if got, _ := MaskKinds(in, nil); got != all {
		t.Error("nil replaces everything, like Mask")
	}
	if got, c := MaskKinds("", nil); got != "" || c != nil {
		t.Error("empty text")
	}
}
