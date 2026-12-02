// The docs registry: ONE list that drives the sidebar, the landing page, the previous/next links and the tests. A page exists when it is in this
// list AND has a content component in src/docs/index.ts (docs.test.ts checks both ways). `pair` names the page for the OTHER audience that covers the
// same feature, so a plain-words guide and its developer reference link to each other; a pair is only set when both pages exist.

export type Audience = "guides" | "developers";
export type DocEntry = { audience: Audience; slug: string; title: string; summary: string; pair?: string };

export const AUDIENCES: Record<Audience, { title: string; blurb: string; cta: string }> = {
  guides: { title: "Guides", blurb: "Plain words, no code: what each part does for you, what it costs, and how to use it safely.", cta: "I want to understand it" },
  developers: { title: "Developer docs", blurb: "The API, headers and exact behaviour: what to send, what comes back, what the rules are.", cta: "I want to build with it" },
};

export const DOCS: DocEntry[] = [
  // ---- Guides (plain words)
  { audience: "guides", slug: "how-it-works", title: "How AI Gateway works", summary: "One door to every AI model: what happens to a request, and where the savings come from.", pair: "quickstart" },
  { audience: "guides", slug: "intelligence-overview", title: "The Intelligence tools, all nine", summary: "Agents, Model rules, Auto routing, Prompts, Datasets, Evaluations, Quality, Savings and Recommendations explained in one page, with a typical path from start to finish." },
  { audience: "guides", slug: "control-costs", title: "Control costs", summary: "API keys, spending limits, customer tags and alerts, so one app or one customer can never surprise you." },
  { audience: "guides", slug: "seeing-what-happens", title: "Seeing what happens", summary: "Logs, usage, traces and the public status page: where to look when you want to know what your apps did.", pair: "architecture" },
  { audience: "guides", slug: "caching", title: "Caching", summary: "Pay once for an answer you would otherwise buy again: exact repeats, same-meaning questions, and provider caching.", pair: "caching" },
  { audience: "guides", slug: "choosing-models", title: "Choosing models", summary: "Agents, rules and defaults: change which model an app uses without changing its code.", pair: "model-selection" },
  { audience: "guides", slug: "test-before-you-switch", title: "Test before you switch", summary: "Stored prompts, datasets and evaluations: find out whether a cheaper model is good enough, on your own data.", pair: "feedback-and-prompts" },
  { audience: "guides", slug: "quality-over-time", title: "Quality over time", summary: "Thumbs up or down, background quality checks, and the scores that tell you how good each model really is for your work." },
  { audience: "guides", slug: "save-money-safely", title: "Save money safely", summary: "Recommendations, 10% trials and weekly suggestions: how a cheaper model gets proven before it replaces anything.", pair: "quality-data" },
  { audience: "guides", slug: "auto-routing", title: "Automatic model choice", summary: "Let the gateway pick the model for each request: what it looks at, the four goals, and how to see why it chose.", pair: "auto-routing" },
  { audience: "guides", slug: "cheaper-first-and-experiments", title: "Cheaper model first and experiments", summary: "Try the cheap model first, test a new model on 10% of traffic, and learn from a small share of requests.", pair: "cascade-and-experiments" },
  { audience: "guides", slug: "training-data", title: "Training data: what is saved and how it is protected", summary: "What the gateway copies when you switch collection on, what is hidden first, who can see it, how long it stays, and how to delete it." },
  { audience: "guides", slug: "own-models", title: "Your own model", summary: "Train a small model on your own traffic: the price and refunds, the quality check, rolling it out step by step, the shadow test, fallback and new versions.", pair: "own-models" },
  { audience: "guides", slug: "security-guardrails", title: "Security guardrails", summary: "What each guardrail catches and misses, watch, hide or refuse, what happens when a check cannot run, and what it costs in time.", pair: "security-errors" },
  { audience: "guides", slug: "limits-and-beta", title: "What is beta, and the limits", summary: "An honest list of what is an estimate, what is a test stand-in, and what does not exist yet." },
  { audience: "guides", slug: "faq", title: "Frequently asked questions", summary: "Short answers to the questions people ask first: code changes, privacy, cost, backups and safety." },
  // ---- Developer docs
  { audience: "developers", slug: "quickstart", title: "Quickstart", summary: "Change the base URL and the key; keep your OpenAI or Anthropic code. curl, Python and Node examples.", pair: "how-it-works" },
  { audience: "developers", slug: "sdks", title: "SDKs and keeping your key safe", summary: "OpenAI, Anthropic and Vercel AI SDK setup (base URLs, TypeScript and Python), how to keep the key on the server, and what protects a key." },
  { audience: "developers", slug: "python-sdk", title: "Python SDK (qantuslab)", summary: "A small Python client for the gateway: agents, stored prompts, tags, feedback and errors you can catch by name. Not published yet." },
  { audience: "developers", slug: "architecture", title: "Architecture and data flow", summary: "What runs where: the gateway, Redis, Supabase, ClickHouse and the workers, one request step by step, and how a log record reaches a dashboard.", pair: "seeing-what-happens" },
  { audience: "developers", slug: "headers", title: "Headers and errors", summary: "Every request header the gateway reads, every response header it sets, and the error codes you can get." },
  { audience: "developers", slug: "model-selection", title: "Model selection", summary: "How the model for a request is decided: agents, @name, X-Agent, rules, lock, defaults and the exact order.", pair: "choosing-models" },
  { audience: "developers", slug: "auto-routing", title: "Auto routing reference", summary: "The exact scoring: task detection, hard filters, quality floor, goal weights, limits JSON, sticky sessions and the routing record.", pair: "auto-routing" },
  { audience: "developers", slug: "cascade-and-experiments", title: "Cascade and experiments", summary: "Cheaper-model-first settings and checks, how both calls are billed, canary splits, exploration and their tags.", pair: "cheaper-first-and-experiments" },
  { audience: "developers", slug: "caching", title: "Caching reference", summary: "Cache settings JSON, what is eligible, per-request overrides, headers and limits for exact, meaning-based and provider caching.", pair: "caching" },
  { audience: "developers", slug: "feedback-and-prompts", title: "Feedback and stored prompts", summary: "The feedback API, and how a request uses a stored prompt: reference, variables, labels, versions and errors.", pair: "test-before-you-switch" },
  { audience: "developers", slug: "quality-data", title: "Quality data and recommendations", summary: "How scores are blended, what monitors and evaluations record, the recommendation rules, trials, the weekly job and its alert.", pair: "save-money-safely" },
  { audience: "developers", slug: "own-models", title: "Own models reference", summary: "Calling <name>-vN, fallback and headers, prices and the ledger, the statuses, the exact quality-check and shadow-test numbers, how a rollout picks requests, and versions.", pair: "own-models" },
  { audience: "developers", slug: "limits-and-failover", title: "Limits, budgets and failover", summary: "Rate-limit buckets, how a request reserves and settles budget, failover order, the circuit breaker and timeouts." },
  { audience: "developers", slug: "security-errors", title: "Security errors and behaviour", summary: "The codes blocked_by_security_policy and security_check_unavailable, Retry-After, streams, fail open or closed and the time bounds.", pair: "security-guardrails" },
];

export const entriesOf = (a: Audience): DocEntry[] => DOCS.filter((d) => d.audience === a);
export const findDoc = (a: string, slug: string): DocEntry | undefined => DOCS.find((d) => d.audience === a && d.slug === slug);
export const hrefOf = (d: Pick<DocEntry, "audience" | "slug">): string => `/docs/${d.audience}/${d.slug}`;

/** The page for the other audience that covers the same feature, if there is one. */
export function pairOf(d: DocEntry): DocEntry | undefined {
  if (!d.pair) return undefined;
  return findDoc(d.audience === "guides" ? "developers" : "guides", d.pair);
}

/** Previous and next page inside the same audience (reading order = list order). */
export function neighbours(d: DocEntry): { prev?: DocEntry; next?: DocEntry } {
  const list = entriesOf(d.audience);
  const i = list.findIndex((x) => x.slug === d.slug);
  return { prev: list[i - 1], next: list[i + 1] };
}
