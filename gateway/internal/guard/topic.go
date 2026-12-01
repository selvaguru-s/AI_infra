package guard

import (
	"regexp"
	"strings"
	"sync"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Topic and keyword rules (Phase 4, G13a). The owner writes: "never discuss bitcoin, crypto", where to look (what people ask, what the model answers, or
// both) and what to do (watch, refuse, or for answers replace the answer with a fixed sentence). Plain rules, no model: words and phrases are matched
// case-insensitively as WHOLE words, so "art" does not match "party". They find the word, not the topic: a question about "digital coins" slips past a rule
// about "crypto" unless that phrase is in the list, which is said on the Security page.
//
// A rule's verdict uses the guardrail id "topic" and the rule's own name as the label (the name is the owner's text, never what the person wrote).

// Topic is the guardrail id topic-rule verdicts carry.
const Topic = "topic"

var topicRegexps sync.Map // the words of a rule (joined) -> *regexp.Regexp

func topicRegexp(words []string) *regexp.Regexp {
	key := strings.Join(words, "\x00")
	if v, ok := topicRegexps.Load(key); ok {
		return v.(*regexp.Regexp)
	}
	alts := make([]string, 0, len(words))
	for _, w := range words {
		if w = strings.TrimSpace(w); w != "" {
			alts = append(alts, regexp.QuoteMeta(w))
		}
	}
	if len(alts) == 0 {
		return nil
	}
	re := regexp.MustCompile(`(?i)(?:^|[^\p{L}\p{N}_])(?:` + strings.Join(alts, "|") + `)(?:$|[^\p{L}\p{N}_])`)
	topicRegexps.Store(key, re)
	return re
}

// TopicRulesFor returns the rules that look at one side: stage In (what people ask) or Out (what the model answers).
func TopicRulesFor(p *keystore.SecurityPolicy, stage string) []keystore.TopicRule {
	if p == nil {
		return nil
	}
	var out []keystore.TopicRule
	for _, r := range p.Rules {
		if (stage == In && r.AppliesIn()) || (stage == Out && r.AppliesOut()) {
			out = append(out, r)
		}
	}
	return out
}

// TopicVerdicts checks the texts against the rules and returns one verdict per rule that matched. flag = watch, block = refuse, replace is reported as a
// mask verdict (the answer is rewritten).
func TopicVerdicts(rules []keystore.TopicRule, stage string, texts []string) []reqlog.Verdict {
	var out []reqlog.Verdict
	for _, r := range rules {
		re := topicRegexp(r.Words)
		if re == nil {
			continue
		}
		n := 0
		for _, t := range texts {
			n += len(re.FindAllStringIndex(t, -1))
		}
		if n == 0 {
			continue
		}
		action := Flag
		switch r.Action {
		case "block":
			action = Block
		case "replace":
			action = Mask
		}
		out = append(out, reqlog.Verdict{Guardrail: Topic, Source: SourceRules, Label: r.Name, Action: action, Stage: stage, Count: n, Score: 1})
	}
	return out
}

// ReplyFor returns the sentence of the first replace rule that matched (by name), or "".
func ReplyFor(rules []keystore.TopicRule, vs []reqlog.Verdict) string {
	for _, v := range vs {
		if v.Guardrail != Topic || v.Action != Mask {
			continue
		}
		for _, r := range rules {
			if r.Name == v.Label && r.Action == "replace" {
				return r.Reply
			}
		}
	}
	return ""
}

// ReplaceAnswer rewrites a non-stream answer so its text is the reply (the first piece of text) and nothing else. nil when the body cannot be read.
func ReplaceAnswer(api string, body []byte, reply string) []byte {
	first := true
	nb, err := WalkAnswer(api, body, func(string) string {
		if first {
			first = false
			return reply
		}
		return ""
	})
	if err != nil || nb == nil {
		return nil
	}
	return nb
}

// topicWords is the sentence part for Summary: "your rule “No crypto”".
func topicWords(vs []reqlog.Verdict, onlyAction string) []string {
	var names []string
	seen := map[string]bool{}
	for _, v := range vs {
		if v.Guardrail != Topic || (onlyAction != "" && v.Action != onlyAction) || seen[v.Label] {
			continue
		}
		seen[v.Label] = true
		names = append(names, "“"+v.Label+"”")
	}
	if len(names) == 0 {
		return nil
	}
	if len(names) == 1 {
		return []string{"a topic you ruled out (rule " + names[0] + ")"}
	}
	return []string{"topics you ruled out (rules " + strings.Join(names, ", ") + ")"}
}
