package guard

import (
	"strings"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

func TestTopicVerdicts(t *testing.T) {
	rules := []keystore.TopicRule{
		{Name: "No crypto", Words: []string{"bitcoin", "crypto currency", "NFT"}, Stage: "both", Action: "block"},
		{Name: "Brand", Words: []string{"cheap"}, Stage: "out", Action: "replace", Reply: "Ask sales."},
		{Name: "Dots", Words: []string{"c++", "a.b"}, Stage: "in", Action: "flag"},
	}
	cases := []struct {
		name, text string
		want       string // "rule:action,..." in rule order
	}{
		{"plain match", "what is Bitcoin worth?", "No crypto:block"},
		{"case does not matter", "BITCOIN", "No crypto:block"},
		{"a phrase", "tell me about crypto currency please", "No crypto:block"},
		{"whole words only", "my favourite bitcoiner and the nftables firewall", ""},
		{"start and end of text", "NFT", "No crypto:block"},
		{"punctuation around it", "(nft), bitcoin.", "No crypto:block"},
		{"replace is reported as mask", "that is a cheap trick", "Brand:mask"},
		{"two rules at once", "cheap bitcoin", "No crypto:block,Brand:mask"},
		{"special characters in a word are not a pattern", "learn c++ today", "Dots:flag"},
		{"a dot is only a dot", "axb", ""},
		{"nothing", "hello there", ""},
		{"accents are letters", "bitcoïn", ""},
	}
	for _, c := range cases {
		var got []string
		for _, v := range TopicVerdicts(rules, Out, []string{c.text}) {
			got = append(got, v.Label+":"+v.Action)
		}
		if strings.Join(got, ",") != c.want {
			t.Errorf("%s: %q gave %v, want %q", c.name, c.text, got, c.want)
		}
	}
}

func TestTopicRulesForAndPolicyParsing(t *testing.T) {
	p := keystore.ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{},"rules":[
		{"n":"a","w":["x1"],"s":"in","a":"block"},{"n":"b","w":["y1"],"s":"out","a":"replace","r":"no"},{"n":"c","w":["z1"],"s":"both","a":"flag"},
		{"n":"empty","w":[],"s":"in","a":"block"},{"n":"typo","w":["t1"],"s":"sideways","a":"explode"},{"n":"noreply","w":["r1"],"s":"out","a":"replace"}]}`))
	if p == nil || len(p.Rules) != 5 || !p.Active() || p.AnyInline() {
		t.Fatalf("rules alone make a policy; a rule with no words is dropped: %+v", p)
	}
	names := func(rs []keystore.TopicRule) string {
		var n []string
		for _, r := range rs {
			n = append(n, r.Name+":"+r.Action)
		}
		return strings.Join(n, ",")
	}
	if got := names(TopicRulesFor(p, In)); got != "a:block,c:flag,typo:flag" {
		t.Fatalf("in: %s (an unknown action is only watched, an unknown stage looks at both sides)", got)
	}
	if got := names(TopicRulesFor(p, Out)); got != "b:replace,c:flag,typo:flag,noreply:block" {
		t.Fatalf("out: %s (a replace with no sentence refuses instead)", got)
	}
	if TopicRulesFor(nil, In) != nil || keystore.ParseSecurityPolicy([]byte(`{"v":1,"guardrails":{},"rules":[]}`)) != nil {
		t.Fatal("nil policy and an empty one")
	}
}

func TestReplaceAnswerAndSummary(t *testing.T) {
	rules := []keystore.TopicRule{{Name: "Brand", Words: []string{"cheap"}, Stage: "out", Action: "replace", Reply: "Ask sales."}}
	vs := TopicVerdicts(rules, Out, []string{"so cheap"})
	if ReplyFor(rules, vs) != "Ask sales." {
		t.Fatal("the reply")
	}
	for api, body := range map[string]string{
		APIChat:      `{"choices":[{"message":{"role":"assistant","content":"so cheap"}}]}`,
		APIMessages:  `{"content":[{"type":"text","text":"so cheap"},{"type":"text","text":"really"}]}`,
		APIResponses: `{"output":[{"type":"message","content":[{"type":"output_text","text":"so cheap"}]}]}`,
	} {
		nb := ReplaceAnswer(api, []byte(body), "Ask sales.")
		if nb == nil || !strings.Contains(string(nb), "Ask sales.") || strings.Contains(string(nb), "cheap") || strings.Contains(string(nb), "really") {
			t.Errorf("%s: %s", api, nb)
		}
	}
	blocked := TopicVerdicts([]keystore.TopicRule{{Name: "No crypto", Words: []string{"nft"}, Stage: "in", Action: "block"}}, In, []string{"nft"})
	if got := Summary(blocked, Block); got != "a topic you ruled out (rule “No crypto”)" {
		t.Fatalf("%q", got)
	}
}
