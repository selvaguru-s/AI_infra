// Package selection decides which model answers a request (module 3.3b, spec "Model selection logic", steps 1-7).
// It is pure: no I/O, so every rule of the spec is covered by table tests. The gateway wires it in (module 3.3c).
//
// Order on every request:
//  1. Agent: the API key's agent, else the X-Agent header, else a "@name" model string. An agent named by the header or
//     "@name" that does not exist is an error (never silently ignored).
//  2. Requested model: the body's "model" ("@name" means "whatever the agent chooses": no rules apply then).
//  3. Rules: key, then agent, then project, then org scope (each in priority order); the FIRST match rewrites the request.
//  4. Lock: a locked agent replaces whatever was asked (by code or by a rule) with its own mode.
//  5. Mode: an exact model name -> specific; "default" -> default; "auto" -> auto; an unknown name -> 404, unless the
//     project turned on "unknown model -> default".
//     6-7. Policy: a model named explicitly (by code, a rule or an agent) that the key may not use is a 403 with the reason,
//     never silently swapped. The default chain (agent, project, org, platform) skips models that are not allowed, do not
//     exist or cannot serve the request, and fails with 403/400 only when none is left.
package selection

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// Modes.
const (
	ModeSpecific = "specific"
	ModeDefault  = "default"
	ModeAuto     = "auto"
)

// Env is what the resolver may ask about models. All functions must be fast and side-effect free.
type Env struct {
	// Lookup resolves a model name or alias to its canonical catalog name.
	Lookup func(name string) (canonical string, ok bool)
	// Allowed reports whether the key/org may use the model (the requested spelling and its canonical name).
	Allowed func(name, canonical string) bool
	// Fits reports whether the model can serve this request (capabilities, context length). nil = always.
	Fits func(canonical string) bool
}

// Config is the per-request input besides the key's Selection.
type Config struct {
	KeyID, ProjectID string
	PlatformDefault  string // the last link of the default chain ("" = none)
	AutoAvailable    bool   // false when the gateway has no auto router configured
	GoalHeader       string // the x-gateway-goal header (module 3.13b); applies unless the agent is locked or was named with "@"
	Roll             int    // 0-99, one number per request (a hash of the request id): a rule with a split of N% applies when Roll < N (module 3.14b)
}

// Step is one line of the explanation ("Why this model?").
type Step struct {
	Step   string `json:"step"`
	Result string `json:"result"`
}

// Decision is the outcome. Model is the canonical catalog name to route to.
type Decision struct {
	Requested string          `json:"requested"`
	Model     string          `json:"model"`
	Mode      string          `json:"mode"`
	Goal      string          `json:"goal,omitempty"`
	Agent     string          `json:"agent,omitempty"`
	Limits    json.RawMessage `json:"limits,omitempty"` // the agent's auto-mode limits (price caps, max latency, allowed models) when the mode is auto
	RuleID    string          `json:"rule_id,omitempty"`
	SplitPct  int             `json:"split_pct,omitempty"` // set when the rule that applied is a canary split (module 3.14b)
	Reason    string          `json:"reason"`
	Fallbacks []string        `json:"fallbacks,omitempty"` // the agent's fallback models that are usable (canonical names)
	Cascade   json.RawMessage `json:"cascade,omitempty"`   // the agent's cascade setting (module 3.14a); the gateway decides whether it applies to this request
	Steps     []Step          `json:"steps"`
}

// Error is a refusal with the HTTP status and code the gateway returns.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func fail(status int, code, format string, a ...any) *Error {
	return &Error{Status: status, Code: code, Message: fmt.Sprintf(format, a...)}
}

// Resolve applies steps 1-7. On error the returned Decision still carries the steps taken so far.
func Resolve(requested, agentHeader string, sel keystore.Selection, cfg Config, env Env) (Decision, *Error) {
	d := Decision{Requested: requested}
	add := func(step, format string, a ...any) { d.Steps = append(d.Steps, Step{step, fmt.Sprintf(format, a...)}) }

	// 1. agent
	var agent *keystore.Profile
	viaName := false
	switch {
	case sel.ProfileID != "" && sel.Profile(sel.ProfileID) != nil:
		agent = sel.Profile(sel.ProfileID)
		add("agent", "%s (attached to the API key)", agent.Name)
		if agentHeader != "" && agentHeader != agent.Name {
			add("agent", "X-Agent: %s ignored: the API key's agent wins", agentHeader)
		}
	case agentHeader != "":
		if agent = sel.ProfileByName(agentHeader); agent == nil {
			return d, fail(400, "agent_not_found", "There is no agent named '%s' for this project. Check the X-Agent header.", agentHeader)
		}
		add("agent", "%s (X-Agent header)", agent.Name)
	case strings.HasPrefix(requested, "@"):
		if agent = sel.ProfileByName(requested[1:]); agent == nil {
			return d, fail(400, "agent_not_found", "There is no agent named '%s' for this project.", requested[1:])
		}
		viaName = true
		add("agent", "%s (model \"%s\")", agent.Name, requested)
	default:
		add("agent", "none")
	}
	if agent != nil {
		d.Agent = agent.Name
		d.Cascade = agent.Cascade
	}
	if strings.HasPrefix(requested, "@") && !viaName {
		if agent == nil || requested[1:] != agent.Name {
			return d, fail(400, "agent_conflict", "The model '%s' names an agent, but this request already uses agent '%s'.", requested, d.Agent)
		}
		viaName = true
	}

	// 2-3. requested model and rules
	want, goal, explicit := requested, "", true
	if viaName {
		want, explicit = "", false
		add("rules", "skipped: \"@%s\" asks for the agent's own choice", agent.Name)
	} else {
		r, skipped := matchRule(want, sel.Rules, cfg, agent)
		for _, sk := range skipped {
			add("rules", "rule %s: %s is a %d%% split and this request is not in it", short(sk.ID), sk.Pattern, sk.SplitPct)
		}
		if r == nil {
			add("rules", "no rule matched")
		} else {
			d.RuleID = r.ID
			if r.SplitPct > 0 && r.SplitPct < 100 {
				d.SplitPct = r.SplitPct
			}
			switch r.Action {
			case "model":
				want = r.Target
				add("rules", "rule %s: %s -> %s (%s scope%s)", short(r.ID), r.Pattern, r.Target, r.Scope, splitNote(r))
			case "default":
				want = ModeDefault
				add("rules", "rule %s: %s -> default (%s scope)", short(r.ID), r.Pattern, r.Scope)
			case "auto":
				want, goal = ModeAuto, r.Goal
				add("rules", "rule %s: %s -> auto, goal %s (%s scope)", short(r.ID), r.Pattern, orDefault(r.Goal, "balanced"), r.Scope)
			}
			d.Reason = fmt.Sprintf("rule %s", short(r.ID))
			if d.SplitPct > 0 {
				d.Reason = fmt.Sprintf("rule %s (canary %d%%)", short(r.ID), d.SplitPct)
			}
		}
	}

	// 4. lock (and "@name"): the agent's own mode replaces the request
	if agent != nil && (agent.Locked || viaName) {
		why := "agent " + agent.Name + " is locked"
		if viaName {
			why = "agent " + agent.Name + " was asked for by name"
		}
		switch agent.Mode {
		case ModeSpecific:
			want, explicit = agent.FixedModel, true
		case ModeAuto:
			want, goal = ModeAuto, agent.Goal
		default:
			want = ModeDefault
		}
		add("lock", "%s: uses %s", why, describe(agent))
		d.Reason, d.RuleID = why, ""
	} else if agent != nil {
		add("lock", "agent %s is not locked: the request decides", agent.Name)
	}

	// 5-7. mode and policy
	switch want {
	case ModeAuto:
		agentOwnsGoal := agent != nil && (agent.Locked || viaName)
		switch {
		case agentOwnsGoal:
			// the agent's goal stands: a locked or named agent replaces what the request says
			if cfg.GoalHeader != "" {
				add("goal", "x-gateway-goal: %s ignored: agent %s decides the goal", cfg.GoalHeader, agent.Name)
			}
		case ValidGoal(cfg.GoalHeader):
			goal = cfg.GoalHeader
			add("goal", "%s (x-gateway-goal header)", goal)
		case cfg.GoalHeader != "":
			add("goal", "x-gateway-goal: %q ignored: use cost, balanced, quality or speed", cfg.GoalHeader)
		case goal == "" && agent != nil && agent.Mode == ModeAuto:
			goal = agent.Goal
		}
		d.Mode, d.Goal = ModeAuto, orDefault(goal, "balanced")
		if agent != nil {
			d.Limits = agent.Limits
		}
		add("mode", "auto, goal %s", d.Goal)
		if !cfg.AutoAvailable {
			return d, fail(400, "auto_not_available", "Automatic model choice (\"auto\") is not available on this gateway. Use a model name or \"default\".")
		}
		add("auto", "the model is chosen for each request from its task, quality, cost and speed")
		return d, nil // the gateway's auto router picks the model (module 3.13b)
	case ModeDefault:
		return resolveDefault(&d, agent, sel, cfg, env, add)
	}
	canonical, ok := env.Lookup(want)
	switch {
	case explicit && !env.Allowed(want, canonicalOr(canonical, ok, want)):
		add("policy", "%s is not allowed for this key or organization", want)
		return d, fail(403, "model_not_allowed", "The model '%s' is not allowed for this API key.%s", want, ruleNote(d))
	case !ok && sel.UnknownToDefault:
		add("mode", "%s is not a known model: the project sends unknown models to the default", want)
		d.Reason = "unknown model, project default"
		return resolveDefault(&d, agent, sel, cfg, env, add)
	case !ok:
		return d, fail(404, "model_not_found", "The model '%s' does not exist or you do not have access to it.%s", want, ruleNote(d))
	}
	d.Mode, d.Model = ModeSpecific, canonical
	if d.Reason == "" {
		d.Reason = "requested"
	}
	add("mode", "specific: %s", canonical)
	d.Fallbacks = usableFallbacks(agent, env, canonical)
	return d, nil
}

// ValidGoal reports whether g is one of the four goals.
func ValidGoal(g string) bool {
	return g == "cost" || g == "balanced" || g == "quality" || g == "speed"
}

// resolveDefault walks the default chain: agent, project, org, platform. Unusable links are skipped and explained.
// d is the caller's Decision (add appends to its Steps), so it is shared, not copied.
func resolveDefault(d *Decision, agent *keystore.Profile, sel keystore.Selection, cfg Config, env Env, add func(string, string, ...any)) (Decision, *Error) {
	d.Mode = ModeDefault
	type link struct{ name, model string }
	var chain []link
	if agent != nil && agent.Mode == ModeSpecific && agent.FixedModel != "" {
		chain = append(chain, link{"agent " + agent.Name, agent.FixedModel})
	}
	chain = append(chain, link{"project default", sel.ProjectDefault}, link{"organization default", sel.OrgDefault}, link{"platform default", cfg.PlatformDefault})
	for _, l := range chain {
		if l.model == "" {
			continue
		}
		canonical, ok := env.Lookup(l.model)
		switch {
		case !ok:
			add("default", "%s %s skipped: not in the catalog", l.name, l.model)
		case !env.Allowed(l.model, canonical):
			add("default", "%s %s skipped: not allowed for this key", l.name, l.model)
		case env.Fits != nil && !env.Fits(canonical):
			add("default", "%s %s skipped: cannot serve this request", l.name, canonical)
		default:
			d.Model = canonical
			if d.Reason == "" || strings.HasPrefix(d.Reason, "unknown model") {
				d.Reason = l.name
			} else {
				d.Reason += ", " + l.name
			}
			add("mode", "default: %s (%s)", canonical, l.name)
			d.Fallbacks = usableFallbacks(agent, env, canonical)
			return *d, nil
		}
	}
	return *d, fail(400, "no_default_model", "No usable default model: set a default model for the project or organization, or send a model name.")
}

// matchRule returns the first enabled rule matching want, scopes in the order key, agent, project, org.
// sel.Rules is already sorted by priority (keystore.buildSelection).
// A rule with a split (1-99%) applies only when cfg.Roll < split_pct; the splits that matched the pattern but were left out are returned too,
// so the explanation can say so.
func matchRule(want string, rules []keystore.Rule, cfg Config, agent *keystore.Profile) (*keystore.Rule, []*keystore.Rule) {
	name := strings.ToLower(want)
	var skipped []*keystore.Rule
	for _, scope := range []string{"key", "agent", "project", "org"} {
		for i := range rules {
			r := &rules[i]
			if r.Scope != scope || !r.Enabled || !Glob(r.Pattern, name) {
				continue
			}
			switch scope {
			case "key":
				if r.ScopeID != cfg.KeyID {
					continue
				}
			case "agent":
				if agent == nil || r.ScopeID != agent.ID {
					continue
				}
			case "project":
				if r.ScopeID != cfg.ProjectID {
					continue
				}
			}
			if r.SplitPct > 0 && r.SplitPct < 100 && cfg.Roll >= r.SplitPct {
				skipped = append(skipped, r) // a canary split this request is not part of: the next rule decides
				continue
			}
			return r, skipped
		}
	}
	return nil, skipped
}

func splitNote(r *keystore.Rule) string {
	if r.SplitPct > 0 && r.SplitPct < 100 {
		return fmt.Sprintf(", canary: %d%% of matching requests", r.SplitPct)
	}
	return ""
}

// Glob matches name against pattern where '*' is any run of characters (including '/', unlike path.Match).
func Glob(pattern, name string) bool {
	if !strings.Contains(pattern, "*") {
		return pattern == name
	}
	parts := strings.Split(pattern, "*")
	if !strings.HasPrefix(name, parts[0]) {
		return false
	}
	rest := name[len(parts[0]):]
	for i, p := range parts[1:] {
		last := i == len(parts)-2
		if last {
			return strings.HasSuffix(rest, p)
		}
		j := strings.Index(rest, p)
		if j < 0 {
			return false
		}
		rest = rest[j+len(p):]
	}
	return true
}

func usableFallbacks(agent *keystore.Profile, env Env, chosen string) []string {
	if agent == nil {
		return nil
	}
	var out []string
	for _, f := range agent.Fallbacks {
		c, ok := env.Lookup(f)
		if ok && c != chosen && env.Allowed(f, c) && (env.Fits == nil || env.Fits(c)) {
			out = append(out, c)
		}
	}
	return out
}

func describe(p *keystore.Profile) string {
	switch p.Mode {
	case ModeSpecific:
		return p.FixedModel
	case ModeAuto:
		return "auto (goal " + orDefault(p.Goal, "balanced") + ")"
	}
	return "the default model"
}

func ruleNote(d Decision) string {
	if d.RuleID != "" {
		return fmt.Sprintf(" (chosen by rule %s)", short(d.RuleID))
	}
	if d.Agent != "" && strings.HasPrefix(d.Reason, "agent ") {
		return fmt.Sprintf(" (chosen by agent %s)", d.Agent)
	}
	return ""
}

func canonicalOr(c string, ok bool, fallback string) string {
	if ok {
		return c
	}
	return fallback
}

func orDefault(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

// short keeps rule ids readable in headers and messages (first 8 characters of the uuid).
func short(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}
