// Package guard is the security guardrail engine (Phase 4). G4 adds the rule layer (L0): the guardrails "secrets" and "pii" are checked with
// the masker's rules and checksums (internal/mask), which are fast enough to run inside a request and need no model. Later modules add
// model-based guardrails behind the same verdicts.
//
// What this package does and does NOT do:
//   - It decides nothing about HTTP. It finds things in text, says what the project's policy wants done (flag, mask, block) and returns the
//     findings as reqlog.Verdicts. The server turns them into an error, a rewritten body or a background event.
//   - It never keeps or reports the text that matched, only the kind and the count.
//   - It looks only at what a person or a tool wrote (the user turns, tool results, the answer), never at the system prompt or the
//     developer's own instructions, which legitimately contain things like a support email address.
package guard

import (
	"sort"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/mask"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Guardrail ids implemented here (the same ids as the database catalog).
const (
	Secrets = "secrets"
	PII     = "pii"
)

// Stages and sources.
const (
	In          = "in"
	Out         = "out"
	SourceRules = "rules"
)

// Actions (the policy modes, as recorded in a verdict).
const (
	Flag  = keystore.ModeFlag
	Mask  = keystore.ModeMask
	Block = keystore.ModeBlock
	// Skipped is recorded when a check could not be done and the guardrail fails OPEN: the request went through unchecked.
	Skipped = "skipped"
)

var ruleIDs = [...]string{Secrets, PII}

// guardrailOf says which guardrail owns a kind the masker finds: secrets are one guardrail, every kind of personal data another.
func guardrailOf(kind string) string {
	if kind == mask.KindSecret {
		return Secrets
	}
	return PII
}

// Modes is the policy of one stage, reduced to the rule guardrails that apply there: guardrail id -> mode. Nil means nothing to do.
type Modes map[string]string

// ModesFor returns the rule guardrails of the policy that apply at the stage. Safe on a nil policy (returns nil).
func ModesFor(p *keystore.SecurityPolicy, stage string) Modes {
	if p == nil {
		return nil
	}
	var m Modes
	for _, id := range ruleIDs {
		g, ok := p.Guardrail(id)
		if !ok || (stage == In && !g.AppliesIn()) || (stage == Out && !g.AppliesOut()) {
			continue
		}
		if m == nil {
			m = Modes{}
		}
		m[id] = g.Mode
	}
	return m
}

// Inline reports whether any guardrail must run inside the request (mask or block): the request path has work to do.
func (m Modes) Inline() bool {
	for _, mode := range m {
		if mode == Mask || mode == Block {
			return true
		}
	}
	return false
}

// Watching reports whether any guardrail is in flag mode (checked in the background).
func (m Modes) Watching() bool {
	for _, mode := range m {
		if mode == Flag {
			return true
		}
	}
	return false
}

// Run checks many pieces of text against one stage's modes and adds the findings up. Not safe for concurrent use.
type Run struct {
	modes  Modes
	stage  string
	counts map[[2]string]int // {guardrail, kind} -> findings
	// Changed is true when a text was rewritten (a guardrail in mask mode found something).
	Changed bool
}

// NewRun starts a run for one stage.
func NewRun(m Modes, stage string) *Run {
	return &Run{modes: m, stage: stage, counts: map[[2]string]int{}}
}

// Text checks one text and returns it, with what the guardrails in mask mode found replaced by placeholders.
func (r *Run) Text(s string) string {
	if len(r.modes) == 0 || s == "" {
		return s
	}
	out, counts := mask.MaskKinds(s, func(kind string) bool { return r.modes[guardrailOf(kind)] == Mask })
	for kind, n := range counts {
		if _, on := r.modes[guardrailOf(kind)]; on {
			r.counts[[2]string{guardrailOf(kind), kind}] += n
		}
	}
	if out != s {
		r.Changed = true
	}
	return out
}

// Verdicts returns the findings, one per guardrail and kind, in a stable order. latencyMS is the time the check took.
func (r *Run) Verdicts(latencyMS float64) []reqlog.Verdict {
	if len(r.counts) == 0 {
		return nil
	}
	out := make([]reqlog.Verdict, 0, len(r.counts))
	for k, n := range r.counts {
		out = append(out, reqlog.Verdict{Guardrail: k[0], Source: SourceRules, Label: k[1], Action: r.modes[k[0]], Stage: r.stage, Count: n, Score: 1, LatencyMS: latencyMS})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Guardrail != out[j].Guardrail {
			return out[i].Guardrail < out[j].Guardrail
		}
		return out[i].Label < out[j].Label
	})
	return out
}

// Blocked reports whether any verdict asks for the request (or the answer) to be refused.
func Blocked(vs []reqlog.Verdict) bool {
	for _, v := range vs {
		if v.Action == Block {
			return true
		}
	}
	return false
}

// Cap lowers every action to at most max (used where a stage cannot act inline, such as a stream's answer: a block becomes a flag).
func Cap(vs []reqlog.Verdict, max string) []reqlog.Verdict {
	rank := map[string]int{Flag: 1, Mask: 2, Block: 3}
	for i := range vs {
		if rank[vs[i].Action] > rank[max] {
			vs[i].Action = max
		}
	}
	return vs
}

// Flags is the compact list written to the request log: "secrets:block:in,pii:flag:out".
func Flags(vs []reqlog.Verdict) string {
	seen := map[string]bool{}
	var parts []string
	for _, v := range vs {
		f := v.Guardrail + ":" + v.Action + ":" + v.Stage
		if !seen[f] {
			seen[f] = true
			parts = append(parts, f)
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}

// Summary is a short human sentence for an error message, naming the guardrails and kinds that fired but never what matched:
// "secrets (secret), personal data (email), a prompt injection attempt (in your message)". onlyAction limits it to verdicts with that action ("" = all).
func Summary(vs []reqlog.Verdict, onlyAction string) string {
	by := map[string][]string{}
	where := map[string]bool{}
	var harm []string
	for _, v := range vs {
		if onlyAction != "" && v.Action != onlyAction {
			continue
		}
		if v.Guardrail == Injection {
			where[injectionWhere(v.Label)] = true
			continue
		}
		if v.Guardrail == Harm {
			harm = append(harm, v.Label)
			continue
		}
		by[v.Guardrail] = append(by[v.Guardrail], v.Label)
	}
	var parts []string
	for _, id := range ruleIDs {
		if l := by[id]; len(l) > 0 {
			sort.Strings(l)
			name := "secrets"
			if id == PII {
				name = "personal data"
			}
			parts = append(parts, name+" ("+strings.Join(l, ", ")+")")
		}
	}
	if len(where) > 0 {
		var w []string
		for k := range where {
			w = append(w, k)
		}
		sort.Strings(w)
		parts = append(parts, "a prompt injection attempt (in "+strings.Join(w, " and ")+")")
	}
	if len(harm) > 0 {
		parts = append(parts, "harmful content ("+harmWords(harm)+")")
	}
	parts = append(parts, agentWords(vs, onlyAction)...)
	parts = append(parts, topicWords(vs, onlyAction)...)
	return strings.Join(parts, ", ")
}

// injectionWhere says in words where an injection verdict found it: the label is "injection.user", "injection.tool_result" or "injection.document".
func injectionWhere(label string) string {
	switch strings.TrimPrefix(label, Injection+".") {
	case "tool_result":
		return "a tool result"
	case "document":
		return "an attached document"
	}
	return "your message"
}
