package keystore

import (
	"bytes"
	"encoding/json"
)

// The security policy (Phase 4, G2) a key's requests are checked against. The database merges the organization's baseline with the
// project's own settings (public.effective_security_policy) so the result is never weaker than the baseline; the gateway only
// READS that effective policy together with the key and never merges anything itself. It is compact: only guardrails that are on.
// A nil policy means nothing is on, which is the common case and costs the request path one nil check.
//
// Like every KeyInfo field it MUST be JSON-serialized: the key cache keeps KeyInfo as JSON in Redis.

// Modes of a guardrail (a guardrail that is off is simply absent).
const (
	ModeFlag  = "flag"  // check in the background, record what was found, change nothing
	ModeMask  = "mask"  // replace the finding before the text goes on
	ModeBlock = "block" // refuse the request (or cut the answer)
)

// Stages: where in the request a guardrail looks.
const (
	StageIn   = "in"
	StageOut  = "out"
	StageBoth = "both"
)

// GuardrailPolicy is one switched-on guardrail.
type GuardrailPolicy struct {
	Mode      string   `json:"mode"`                // flag | mask | block
	Threshold *float64 `json:"threshold,omitempty"` // a score at or above this counts; nil = the detector's calibrated default
	Fail      string   `json:"fail"`                // open: a detector that is down lets the request through; closed: it refuses
	Stage     string   `json:"stage"`               // in | out | both
}

// Inline reports whether this guardrail must run inside the request (it can change or refuse it) rather than in the background.
func (g GuardrailPolicy) Inline() bool { return g.Mode == ModeMask || g.Mode == ModeBlock }

// AppliesIn / AppliesOut: whether the guardrail looks at the prompt side / the answer side.
func (g GuardrailPolicy) AppliesIn() bool  { return g.Stage == StageIn || g.Stage == StageBoth }
func (g GuardrailPolicy) AppliesOut() bool { return g.Stage == StageOut || g.Stage == StageBoth }

// SecurityPolicy is the effective policy of a key's project.
type SecurityPolicy struct {
	Guardrails map[string]GuardrailPolicy `json:"guardrails"`
	HoldBack   bool                       `json:"hold_back,omitempty"` // streaming: release the answer in checked windows
	Rules      []TopicRule                `json:"rules,omitempty"`     // G13a: the owner's topic and keyword rules (organization rules first)
	// Schema is the project's output JSON schema (G13b), as the owner wrote it. Kept as raw JSON so the cache round trip cannot change it; the gateway
	// compiles it once per text (guard.CompileSchema).
	Schema json.RawMessage `json:"schema,omitempty"`
}

// TopicRule is one keyword or topic rule an owner wrote (G13a): "never discuss bitcoin".
type TopicRule struct {
	Name   string   `json:"n"`
	Words  []string `json:"w"`
	Stage  string   `json:"s"`           // in | out | both
	Action string   `json:"a"`           // flag | block | replace
	Reply  string   `json:"r,omitempty"` // the sentence an answer is replaced with (action replace)
}

// AppliesIn / AppliesOut: whether the rule looks at the prompt side / the answer side.
func (r TopicRule) AppliesIn() bool  { return r.Stage == StageIn || r.Stage == StageBoth }
func (r TopicRule) AppliesOut() bool { return r.Stage == StageOut || r.Stage == StageBoth }

// HasRules reports whether any topic rule is set. Safe on a nil policy.
func (p *SecurityPolicy) HasRules() bool { return p != nil && len(p.Rules) > 0 }

// Guardrail returns the settings of one guardrail and whether it is on. Safe on a nil policy.
func (p *SecurityPolicy) Guardrail(id string) (GuardrailPolicy, bool) {
	if p == nil {
		return GuardrailPolicy{}, false
	}
	g, ok := p.Guardrails[id]
	return g, ok
}

// Active reports whether any guardrail is on. Safe on a nil policy.
func (p *SecurityPolicy) Active() bool {
	return p != nil && (len(p.Guardrails) > 0 || len(p.Rules) > 0 || len(p.Schema) > 0)
}

// AnyInline reports whether any guardrail can change or refuse a request, i.e. whether the request path has work to do at all.
func (p *SecurityPolicy) AnyInline() bool {
	if p == nil {
		return false
	}
	for _, g := range p.Guardrails {
		if g.Inline() {
			return true
		}
	}
	return false
}

// ParseSecurityPolicy reads the database's effective policy ({"v":1,"guardrails":{...},"streaming":{"hold_back":true}}, or null).
// It never fails a request: junk gives nil, and a single bad entry is skipped, except that an entry whose mode is unknown is kept as
// "flag" rather than dropped (a typo must not silently switch protection off). Missing fail and stage take the safe defaults of the
// database's merge: open, and both.
func ParseSecurityPolicy(raw []byte) *SecurityPolicy {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var in struct {
		Guardrails map[string]struct {
			Mode      string   `json:"mode"`
			Threshold *float64 `json:"threshold"`
			Fail      string   `json:"fail"`
			Stage     string   `json:"stage"`
		} `json:"guardrails"`
		Streaming struct {
			HoldBack bool `json:"hold_back"`
		} `json:"streaming"`
		Rules  []TopicRule     `json:"rules"`
		Schema json.RawMessage `json:"schema"`
	}
	if json.Unmarshal(raw, &in) != nil || (len(in.Guardrails) == 0 && len(in.Rules) == 0 && !hasSchema(in.Schema)) {
		return nil
	}
	out := &SecurityPolicy{Guardrails: make(map[string]GuardrailPolicy, len(in.Guardrails)), HoldBack: in.Streaming.HoldBack}
	if hasSchema(in.Schema) {
		out.Schema = in.Schema
	}
	for _, r := range in.Rules { // a rule with no words does nothing; an unknown action is only watched, an unknown stage looks at both sides
		if len(r.Words) == 0 {
			continue
		}
		if r.Action != "block" && r.Action != "replace" {
			r.Action = "flag"
		}
		if r.Action == "replace" && r.Reply == "" {
			r.Action = "block"
		}
		if r.Stage != StageIn && r.Stage != StageOut {
			r.Stage = StageBoth
		}
		out.Rules = append(out.Rules, r)
	}
	for id, g := range in.Guardrails {
		switch g.Mode {
		case ModeFlag, ModeMask, ModeBlock:
		case "", "off":
			continue
		default:
			g.Mode = ModeFlag
		}
		if g.Fail != "closed" {
			g.Fail = "open"
		}
		if g.Stage != StageIn && g.Stage != StageOut {
			g.Stage = StageBoth
		}
		out.Guardrails[id] = GuardrailPolicy{Mode: g.Mode, Threshold: g.Threshold, Fail: g.Fail, Stage: g.Stage}
	}
	if len(out.Guardrails) == 0 && len(out.Rules) == 0 && len(out.Schema) == 0 {
		return nil
	}
	return out
}

// hasSchema: a schema is a JSON object (anything else, including null, means none).
func hasSchema(raw json.RawMessage) bool {
	t := bytes.TrimSpace(raw)
	return len(t) > 1 && t[0] == '{'
}
