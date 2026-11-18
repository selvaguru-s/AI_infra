// Diagrams: models and routing. Sources: gateway/internal/selection/selection.go (order, errors, default chain), gateway/internal/router/router.go (goal weights 0.60/0.30/0.10, 0.40/0.50/0.10, 0.85/0.10/0.05,
// 0.50/0.10/0.40; FloorFraction 0.90 and 0.95), gateway/internal/server/autoroute.go, routing/sessions.go (30 minutes), gateway/internal/cascade + server/cascade.go, selection.go split_pct (roll < split_pct), decisions.md 3.3, 3.13, 3.14.
import { SplitBar } from "./primitives";
import { Workflow } from "./workflow";

export function SelectionOrderDiagram() {
  return (
    <Workflow id="selection-order" title="How the model for a request is decided" cw={146} rh={104}
      desc="The agent is found, the first matching rule may change the model, a locked agent can overrule it, the mode is resolved, and the policy decides whether the model is allowed and able."
      nodes={[
        { id: "agent", label: "Find the agent", sub: "key · X-Agent · @name", kind: "start", col: 0, row: 0 },
        { id: "rules", label: "First matching\nrule", sub: "may change\nthe model", col: 1, row: 0 },
        { id: "lock", label: "Agent\nlocked?", kind: "decision", col: 2, row: 0 },
        { id: "own", label: "Use the agent's\nown choice", col: 2, row: 1 },
        { id: "mode", label: "Resolve\nthe mode", sub: "named · default ·\nauto", col: 3, row: 0 },
        { id: "pol", label: "Allowed\nand able?", kind: "decision", col: 4, row: 0 },
        { id: "run", label: "Run the\nmodel", kind: "end", col: 5, row: 0 },
        { id: "no", label: "Refused", sub: "403 · 404 · 400", kind: "bad", col: 4, row: 1 },
      ]}
      edges={[
        { from: "agent", to: "rules" }, { from: "rules", to: "lock" }, { from: "lock", to: "mode", label: "no" }, { from: "lock", to: "own", label: "yes", sides: "bt" }, { from: "own", to: "mode", sides: "rb" },
        { from: "mode", to: "pol" }, { from: "pol", to: "run", label: "yes", tone: "good" }, { from: "pol", to: "no", label: "no", tone: "bad", sides: "bt" },
      ]}
      words={["Find the agent: the key's agent, else the X-Agent header, else a model written as @name.", "The first matching rule may change the requested model.", "If the agent is locked it overrules what the code or a rule asked and uses its own choice.", "Resolve the mode: a named model, the default, or automatic.", "Policy: if the model is allowed for the key and able to serve the request it runs; otherwise the request is refused (403, 404 or 400) and a forbidden model is never swapped silently."]} />
  );
}

export function RuleScope() {
  return (
    <Workflow id="rule-scope" title="Which rule wins" cw={250} rh={84}
      desc="The most specific rule that matches wins: first a rule for the API key, then the agent, the project and finally the organization. If none matches the model is used as requested."
      nodes={[
        { id: "req", label: "A request for model X", kind: "start", col: 0, row: 0 },
        { id: "k", label: "Rule for this\nAPI key?", kind: "decision", col: 0, row: 1 },
        { id: "a", label: "Rule for this\nagent?", kind: "decision", col: 0, row: 2 },
        { id: "p", label: "Rule for this\nproject?", kind: "decision", col: 0, row: 3 },
        { id: "o", label: "Rule for the whole\norganization?", kind: "decision", col: 0, row: 4 },
        { id: "none", label: "No rule: model X\nas requested", kind: "end", col: 0, row: 5 },
        { id: "use", label: "Use that rule", sub: "inside one level, the lowest\npriority number is tried first", kind: "good", col: 1, row: 2 },
      ]}
      edges={[
        { from: "req", to: "k" }, { from: "k", to: "a", label: "no" }, { from: "a", to: "p", label: "no" }, { from: "p", to: "o", label: "no" }, { from: "o", to: "none", label: "no" },
        { from: "k", to: "use", label: "yes", tone: "good", sides: "rt" }, { from: "a", to: "use", label: "yes", tone: "good" }, { from: "p", to: "use", label: "yes", tone: "good", sides: "rb" }, { from: "o", to: "use", label: "yes", tone: "good", sides: "rb" },
      ]}
      words={["A request names model X.", "Is there a rule for this API key? If yes, use it (the most specific).", "If not, a rule for the agent; then for the project; then for the whole organization.", "If no rule matches anywhere, model X is used as requested.", "Inside one level the rule with the lowest priority number is tried first, and the first match wins."]} />
  );
}

export function SelectionFlow() {
  return (
    <Workflow id="selection-flow" title="The decision, with the ways it can fail" cw={150} rh={112}
      desc="The agent is found (unknown names are refused), the first matching rule applies, a locked agent can overrule, the mode is resolved, and policy decides whether the model is allowed. Each refusal has its own error code."
      nodes={[
        { id: "e1", label: "400", sub: "agent_not_found\nagent_conflict", kind: "bad", col: 0, row: 0 },
        { id: "e2", label: "404 / 400", sub: "model_not_found\nauto_not_available\nno_default_model", kind: "bad", col: 3, row: 0 },
        { id: "e3", label: "403", sub: "model_not_allowed", kind: "bad", col: 4, row: 0 },
        { id: "agent", label: "Find the agent", sub: "key · X-Agent · @name", kind: "start", col: 0, row: 1 },
        { id: "rules", label: "First matching\nrule", sub: "split rules apply\nto their share", col: 1, row: 1 },
        { id: "lock", label: "Agent\nlocked?", kind: "decision", col: 2, row: 1 },
        { id: "own", label: "Use the agent's\nmode", col: 2, row: 2 },
        { id: "mode", label: "Resolve\nthe mode", sub: "name · default · auto", col: 3, row: 1 },
        { id: "pol", label: "Allowed\nfor this key?", kind: "decision", col: 4, row: 1 },
        { id: "run", label: "Run it", sub: "with backups", kind: "end", col: 5, row: 1 },
      ]}
      edges={[
        { from: "agent", to: "rules" }, { from: "rules", to: "lock" }, { from: "lock", to: "mode", label: "no" }, { from: "lock", to: "own", label: "yes", sides: "bt" }, { from: "own", to: "mode", sides: "rb" },
        { from: "mode", to: "pol" }, { from: "pol", to: "run", label: "yes", tone: "good" },
        { from: "agent", to: "e1", tone: "bad", sides: "tb", dashed: true }, { from: "mode", to: "e2", tone: "bad", sides: "tb", dashed: true }, { from: "pol", to: "e3", label: "no", tone: "bad", sides: "tb" },
      ]}
      words={["Find the agent. An unknown X-Agent or @name is refused with 400 agent_not_found; @other on a key that has a different agent is 400 agent_conflict.", "Apply the first matching rule (scopes: key, agent, project, organization). A split rule applies only to its share of requests.", "A locked agent replaces the request's model with its own mode.", "Resolve the mode: an unknown name is 404 model_not_found; auto may be unavailable (400 auto_not_available); the default chain may have nothing usable (400 no_default_model).", "Policy: a named model that the key may not use is 403 model_not_allowed, never swapped silently. Otherwise the model runs, with backups."]} />
  );
}

export function DefaultChain() {
  return (
    <Workflow id="default-chain" title="The default chain: the first usable link wins" cw={250} rh={84}
      desc="For the model name default, the agent's own model is tried first, then the project default, the organization default and the platform default. A link is usable when the model is allowed for the key, exists, and can serve the request."
      nodes={[
        { id: "req", label: "model: \"default\"", kind: "start", col: 0, row: 0 },
        { id: "a", label: "Agent's own\nmodel usable?", kind: "decision", col: 0, row: 1 },
        { id: "p", label: "Project default\nusable?", kind: "decision", col: 0, row: 2 },
        { id: "o", label: "Organization default\nusable?", kind: "decision", col: 0, row: 3 },
        { id: "f", label: "Platform default\nusable?", kind: "decision", col: 0, row: 4 },
        { id: "err", label: "400", sub: "no_default_model", kind: "bad", col: 0, row: 5 },
        { id: "use", label: "Use that model", sub: "usable = allowed for the key,\nexists, can serve the request", kind: "good", col: 1, row: 2 },
      ]}
      edges={[
        { from: "req", to: "a" }, { from: "a", to: "p", label: "no" }, { from: "p", to: "o", label: "no" }, { from: "o", to: "f", label: "no" }, { from: "f", to: "err", label: "no", tone: "bad" },
        { from: "a", to: "use", label: "yes", tone: "good", sides: "rt" }, { from: "p", to: "use", label: "yes", tone: "good" }, { from: "o", to: "use", label: "yes", tone: "good", sides: "rb" }, { from: "f", to: "use", label: "yes", tone: "good", sides: "rb" },
      ]}
      words={["The request asks for the model name default.", "First the agent's own model (only if its mode is a specific model), then the project default, then the organization default, then the platform default (gpt-5-mini unless changed).", "The first link that is usable wins: allowed for the key, existing, and able to serve the request.", "If every link is unusable the answer is 400 no_default_model."]} />
  );
}

export function AutoPipelineGuide() {
  return (
    <Workflow id="auto-pipeline" title="What automatic choice does for each request" cw={150} rh={112}
      desc="The gateway finds the kind of work, keeps only models that are allowed and able, drops those below a quality bar, scores the rest by your goal and picks the best, lining up two backups."
      nodes={[
        { id: "req", label: "Request", sub: "model: auto", kind: "start", col: 0, row: 0 },
        { id: "task", label: "Find the kind\nof work", sub: "tools · image · JSON\nor by meaning", col: 1, row: 0 },
        { id: "keep", label: "Keep models that\nare allowed\nand able", col: 2, row: 0 },
        { id: "bar", label: "Quality bar", sub: "drop models below\n90% of the best\n(95% if hard)", col: 3, row: 0 },
        { id: "score", label: "Score by\nyour goal", sub: "quality · cost ·\nspeed", col: 4, row: 0 },
        { id: "pick", label: "Pick the best", sub: "+ 2 backups", kind: "end", col: 5, row: 0 },
        { id: "none", label: "None left", sub: "400 auto_no_model", kind: "bad", col: 2, row: 1 },
      ]}
      edges={[
        { from: "req", to: "task" }, { from: "task", to: "keep" }, { from: "keep", to: "bar" }, { from: "bar", to: "score" }, { from: "score", to: "pick" }, { from: "keep", to: "none", label: "nothing fits", tone: "bad", sides: "bt" },
      ]}
      words={["A request arrives with model auto.", "Find the kind of work: tools, an image or a JSON answer are clear; otherwise the meaning of the message decides.", "Keep only models that are allowed (your key, your agent's list and limits) and able (a working provider, the needed abilities, a quality score). If none is left: 400 auto_no_model.", "Quality bar: drop models below 90% of the best remaining (95% for hard prompts).", "Score the rest by your goal from quality, the cost of this request and speed, and pick the best; the next two are lined up as backups."]} />
  );
}

export function AutoPipelineDev() {
  return (
    <Workflow id="auto-pipeline-dev" title="The router, step by step" cw={156} rh={118}
      desc="Task detection, hard filters with recorded reasons, the quality floor, the score, the choice with fallbacks, and the routing record."
      nodes={[
        { id: "task", label: "Task", sub: "rules → system-prompt\ncache → embedding\n(≤ 250 ms) → general", kind: "start", col: 0, row: 0 },
        { id: "hard", label: "Hard filters", sub: "allowlist · route ·\nbreaker · abilities ·\ncontext · caps ·\nquality score", col: 1, row: 0 },
        { id: "floor", label: "Quality floor", sub: "0.90 × best Q\n(0.95 for\ndifficulty 4-5)", col: 2, row: 0 },
        { id: "score", label: "Score", sub: "wq·Q − wc·C − wl·L\neach rescaled 0..1", col: 3, row: 0 },
        { id: "choose", label: "Choose", sub: "highest score;\nties: Q, cost, name", col: 4, row: 0 },
        { id: "rec", label: "Record", sub: "routing JSON on\nthe request row", kind: "store", col: 5, row: 0 },
        { id: "none", label: "None left", sub: "400 auto_no_model", kind: "bad", col: 1, row: 1 },
        { id: "fb", label: "#2 and #3 become\nfallbacks", kind: "good", col: 4, row: 1 },
      ]}
      edges={[
        { from: "task", to: "hard" }, { from: "hard", to: "floor" }, { from: "floor", to: "score" }, { from: "score", to: "choose" }, { from: "choose", to: "rec" },
        { from: "hard", to: "none", label: "every drop has a reason", tone: "bad", sides: "bt", dashed: true }, { from: "choose", to: "fb", sides: "bt" },
      ]}
      words={["Task: free rules (tools, image, JSON format), then the per-system-prompt cache, then one embedding within 250 ms, else general.", "Hard filters (each drop recorded with a reason): key allowlist, usable route and credential, breaker, capabilities, context window, agent allowed models, price and latency caps, a quality score exists. If nothing survives: 400 auto_no_model.", "Quality floor: 0.90 times the best remaining quality (0.95 for difficulty 4-5).", "Score: wq·Q − wc·C − wl·L, with Q, C and L each rescaled to 0..1 across the survivors.", "Choose the highest score (ties: higher quality, lower cost, name); ranked #2 and #3 become the fallbacks.", "Store the decision as JSON on the request row."]} />
  );
}

export function GoalWeights() {
  const row = (label: string, q: number, c: number, l: number) => ({ label, parts: [{ name: "quality", pct: q }, { name: "cost", pct: c }, { name: "speed", pct: l }] });
  return (
    <SplitBar id="goal-weights" title="What each goal cares about (weights)" rows={[
      row("Balanced (default)", 60, 30, 10), row("Cost", 40, 50, 10), row("Quality", 85, 10, 5), row("Speed", 50, 10, 40),
    ]} caption="Quality is rescaled across the remaining models like cost and speed, so the quality goal can pick the best, most expensive model when it is clearly better." />
  );
}

export function CascadeFlow() {
  return (
    <Workflow id="cascade-flow" title="Cheaper model first" cw={190} rh={108}
      desc="If cheaper-first applies, the cheap model answers and its answer is checked. A good answer is returned and you pay one cheap call. Otherwise the normal model runs once and you pay for both calls. For streaming, or when the cheap model cannot be used, the normal model answers directly."
      nodes={[
        { id: "req", label: "Request", sub: "agent with a cheaper\nmodel set", kind: "start", col: 0, row: 1 },
        { id: "skip", label: "Streaming, or cheap\nmodel unusable?", kind: "decision", col: 1, row: 1 },
        { id: "cheap", label: "Cheap model\nanswers", col: 2, row: 1 },
        { id: "chk", label: "Empty, refusal or\nbad JSON?", kind: "decision", col: 3, row: 1 },
        { id: "ok", label: "Return the cheap answer", sub: "you pay one cheap call", kind: "good", col: 4, row: 1 },
        { id: "strong", label: "Normal model runs\nonce", col: 3, row: 2 },
        { id: "ret", label: "Return that answer", sub: "you pay for both calls\n(if the cheap one ran)", kind: "end", col: 4, row: 2 },
      ]}
      edges={[
        { from: "req", to: "skip" }, { from: "skip", to: "cheap", label: "no" }, { from: "cheap", to: "chk" }, { from: "chk", to: "ok", label: "no: good", tone: "good" },
        { from: "chk", to: "strong", label: "yes: discard", sides: "bt" }, { from: "skip", to: "strong", label: "yes: skip", sides: "bl" }, { from: "strong", to: "ret" },
      ]}
      words={["A request arrives for an agent that has a cheaper model set.", "If the request streams, or the cheap model cannot be used (not allowed, no route, cannot do what the request needs), the cascade is skipped and the normal model answers.", "Otherwise the cheap model answers and the answer is checked for being empty, a refusal, or (when JSON was requested) invalid JSON.", "A good answer is returned and you pay for one cheap call.", "A bad answer is thrown away and the normal model runs once; you pay for both calls."]} />
  );
}

export function CanaryRoll() {
  return (
    <Workflow id="canary-roll" title="How a request lands in a 10% test" cw={200} rh={104}
      desc="Each request gets a number from 0 to 99 from its id. If the number is below the share (10) the rule applies and the request uses the new model and is tagged; otherwise the next rule or the requested model decides."
      nodes={[
        { id: "req", label: "Request for model X", sub: "a rule with a 10% share matches", kind: "start", col: 0, row: 0 },
        { id: "roll", label: "Roll 0 to 99", sub: "from the request id,\nthe same id always\ngets the same number", col: 1, row: 0 },
        { id: "dec", label: "Roll below 10?", kind: "decision", col: 2, row: 0 },
        { id: "new", label: "Use the new model", sub: "tagged experiment=canary", kind: "good", col: 3, row: 0 },
        { id: "cur", label: "Next rule, or model X\nas requested", kind: "end", col: 2, row: 1 },
      ]}
      edges={[{ from: "req", to: "roll" }, { from: "roll", to: "dec" }, { from: "dec", to: "new", label: "yes", tone: "good" }, { from: "dec", to: "cur", label: "no", sides: "bt" }]}
      words={["A request for model X matches a rule that has a 10% share.", "It gets a number from 0 to 99 taken from its id (the same id always gets the same number).", "If the number is below 10 it uses the new model and is tagged experiment=canary so a monitor can judge it.", "Otherwise the rule is skipped and the next rule, or model X as requested, decides."]} />
  );
}

export function CanarySplit() {
  return (
    <SplitBar id="canary-split" title="Testing on a share of traffic" rows={[
      { label: "Canary: a rule with a 10% share", parts: [{ name: "keep using the current model", pct: 90 }, { name: "use the new model", pct: 10, note: "judged by a monitor" }] },
      { label: "Exploration: an automatic agent with 2%", parts: [{ name: "the router's first choice", pct: 98 }, { name: "the runner-up", pct: 2, note: "so its quality can be measured" }] },
    ]} caption="Conversations keep their model: exploration never moves a session." />
  );
}

export function StickySession() {
  return (
    <Workflow id="sticky-session" title="A conversation keeps its model for 30 minutes" cw={200} rh={108}
      desc="A request in a session reuses the remembered model if it is still a valid choice; otherwise the router picks again and the new choice is remembered for 30 minutes. If failover answers from another model, the session moves to that model."
      nodes={[
        { id: "req", label: "Request in a session", kind: "start", col: 0, row: 0 },
        { id: "known", label: "Model remembered\nfor this session?", kind: "decision", col: 1, row: 0 },
        { id: "valid", label: "Still a valid\nchoice?", kind: "decision", col: 2, row: 0 },
        { id: "use", label: "Use the same model", sub: "the 30 minutes renew", kind: "good", col: 3, row: 0 },
        { id: "route", label: "Router picks\nthe best model", col: 2, row: 1 },
        { id: "rem", label: "Remember it", sub: "30 minutes; moves to the\nmodel that really answered\nif failover was needed", kind: "store", col: 3, row: 1 },
      ]}
      edges={[
        { from: "req", to: "known" }, { from: "known", to: "valid", label: "yes" }, { from: "valid", to: "use", label: "yes", tone: "good" },
        { from: "known", to: "route", label: "no", sides: "bl" }, { from: "valid", to: "route", label: "no", sides: "bt" }, { from: "route", to: "rem" },
      ]}
      words={["A request arrives in a session (an X-Gateway-Session-Id, or a hash of the system prompt and first message).", "If a model is remembered and still a valid choice (not filtered out, above the quality floor), it is reused and the 30 minutes renew.", "Otherwise the router picks the best model again.", "The choice is remembered for 30 minutes; if failover answers from another model, the session moves to the model that worked."]} />
  );
}
