// Savings insights (module 3.5a): pure, client-safe math. The server-only queries are in lib/insights.ts.
// Every number is an ESTIMATE built from the last 30 days of the request log; the assumptions are the constants below.

/** Input tokens billed at this share of the normal price when the provider's prompt cache hits (OpenAI/Azure: 50%). */
export const PROVIDER_CACHE_INPUT_DISCOUNT = 0.5;
/** Output tokens are priced roughly this many times an input token; used to split a request's cost into input and output. */
export const OUTPUT_TO_INPUT_PRICE = 4;
/** A small model is assumed to cost this share of a frontier model for the same tiny job. */
export const SMALL_MODEL_COST_RATIO = 0.2;
export const MIN_REPEATS = 3; // identical prompts needed before it is a pattern
export const MIN_LONG_PROMPT_REQUESTS = 5;
export const LONG_PROMPT_TOKENS = 1024;
export const TINY_OUTPUT_TOKENS = 50;
export const WINDOW_DAYS = 30;

const SMALL_MARKERS = /(mini|nano|haiku|flash|lite|small|tiny|instant|embed)/i;
/** A chat model counts as "frontier" unless its name says it is a small one. */
export const isFrontier = (model: string): boolean => model !== "" && !SMALL_MARKERS.test(model);

export type InsightKind = "repeat-prompts" | "provider-caching" | "max-tokens" | "frontier-tiny" | "retries" | "billed-errors";
export type Insight = {
  kind: InsightKind;
  title: string;
  what: string;
  why: string;
  /** estimated USD per month; null = no direct dollar saving (shown as "—") */
  usdPerMonth: number | null;
  requests: number;
  action: { label: string; href: string };
};

// ---- raw rows from ClickHouse
export type RepeatRow = { project_id: string; model: string; prompt_hash: string; n: number; cost: number };
export type LongSystemRow = { project_id: string; model: string; system_hash: string; n: number; pt: number; ct: number; cost: number };
export type MaxTokensRow = { project_id: string; model: string; n: number; req: number; ct: number };
export type TinyRow = { project_id: string; model: string; n: number; cost: number };
export type RetryRow = { n: number; extra_attempts: number; avg_latency_ms: number; base_latency_ms: number };
export type ErrorRow = { n: number; cost: number };

/** Money for the repeated copies of a prompt: of n identical requests, n-1 could have been answered from the cache. */
export function repeatSavings(rows: RepeatRow[], cacheOffProjects: Set<string>): { usd: number; requests: number } {
  let usd = 0, requests = 0;
  for (const r of rows) {
    if (!cacheOffProjects.has(r.project_id) || r.n < MIN_REPEATS) continue;
    usd += (r.cost * (r.n - 1)) / r.n;
    requests += r.n - 1;
  }
  return { usd, requests };
}

/** The input share of a request's cost, given the output costs OUTPUT_TO_INPUT_PRICE times more per token. */
export function inputShare(promptTokens: number, completionTokens: number): number {
  const input = promptTokens, output = completionTokens * OUTPUT_TO_INPUT_PRICE;
  return input + output > 0 ? input / (input + output) : 0;
}

/** Long stable system prompts sent without provider caching: the discount applies to the input part of the cost. */
export function providerCachingSavings(rows: LongSystemRow[]): { usd: number; requests: number } {
  let usd = 0, requests = 0;
  for (const r of rows) {
    if (r.n < MIN_LONG_PROMPT_REQUESTS) continue;
    usd += r.cost * inputShare(r.pt, r.ct) * PROVIDER_CACHE_INPUT_DISCOUNT;
    requests += r.n;
  }
  return { usd, requests };
}

/** Frontier models answering in under TINY_OUTPUT_TOKENS tokens: a small model would do the same job for a fraction. */
export function frontierTinySavings(rows: TinyRow[]): { usd: number; requests: number } {
  let usd = 0, requests = 0;
  for (const r of rows) {
    if (!isFrontier(r.model)) continue;
    usd += r.cost * (1 - SMALL_MODEL_COST_RATIO);
    requests += r.n;
  }
  return { usd, requests };
}

export const perMonth = (usdInWindow: number, windowDays = WINDOW_DAYS): number => (usdInWindow * 30) / windowDays;

export function money(v: number | null): string {
  if (v === null) return "—";
  if (v === 0) return "$0.00";
  return v < 0.01 ? "<$0.01" : `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export type InsightInput = {
  repeats: RepeatRow[]; longSystem: LongSystemRow[]; maxTokens: MaxTokensRow[]; tiny: TinyRow[]; retries: RetryRow | null; billedErrors: ErrorRow | null;
  cacheOffProjects: Set<string>;
};

/** Turns the raw rows into cards (only the ones that apply), biggest dollar estimate first. */
export function buildInsights(i: InsightInput): Insight[] {
  const out: Insight[] = [];
  const rep = repeatSavings(i.repeats, i.cacheOffProjects);
  if (rep.requests > 0)
    out.push({
      kind: "repeat-prompts", title: "Repeated identical prompts",
      what: `${rep.requests.toLocaleString()} requests repeated a prompt that was already answered, in projects where the cache is off.`,
      why: "The exact cache returns the earlier answer for an identical request at no provider cost.",
      usdPerMonth: perMonth(rep.usd), requests: rep.requests, action: { label: "Turn on the cache", href: "/settings" },
    });
  const lp = providerCachingSavings(i.longSystem);
  if (lp.requests > 0)
    out.push({
      kind: "provider-caching", title: "Long system prompts without provider caching",
      what: `${lp.requests.toLocaleString()} requests re-sent the same system prompt (over ${LONG_PROMPT_TOKENS.toLocaleString()} tokens) and none of it was served from the provider's prompt cache.`,
      why: `Providers bill cached input at about ${Math.round(PROVIDER_CACHE_INPUT_DISCOUNT * 100)}% of the normal price. Keep the stable part of the prompt first and the changing part last.`,
      usdPerMonth: perMonth(lp.usd), requests: lp.requests, action: { label: "Turn on prompt caching", href: "/settings" },
    });
  const ft = frontierTinySavings(i.tiny.filter((r) => r.n >= 10));
  if (ft.requests > 0)
    out.push({
      kind: "frontier-tiny", title: "Big models giving tiny answers",
      what: `${ft.requests.toLocaleString()} requests to a frontier model produced fewer than ${TINY_OUTPUT_TOKENS} tokens.`,
      why: `Short, simple answers rarely need a frontier model. A small model is assumed to cost ${Math.round(SMALL_MODEL_COST_RATIO * 100)}% as much.`,
      usdPerMonth: perMonth(ft.usd), requests: ft.requests, action: { label: "Open model rules", href: "/rules" },
    });
  if (i.billedErrors && i.billedErrors.n > 0)
    out.push({
      kind: "billed-errors", title: "Errors that were still billed",
      what: `${i.billedErrors.n.toLocaleString()} failed requests still carried a cost.`,
      why: "A request that errors after the provider started answering is billed. Check the error codes and the client's retry limits.",
      usdPerMonth: perMonth(i.billedErrors.cost), requests: i.billedErrors.n, action: { label: "See failed requests", href: "/logs" },
    });
  const mt = i.maxTokens.filter((r) => r.n >= 5);
  if (mt.length > 0) {
    const n = mt.reduce((s, r) => s + r.n, 0);
    out.push({
      kind: "max-tokens", title: "max_tokens far above the real answer",
      what: `${n.toLocaleString()} requests allowed at least 10x more output than they used.`,
      why: "Not billed directly, but a tight limit caps the cost of a runaway answer and lets providers schedule the request sooner.",
      usdPerMonth: null, requests: n, action: { label: "See these requests", href: "/logs" },
    });
  }
  if (i.retries && i.retries.n > 0)
    out.push({
      kind: "retries", title: "Retries and failovers",
      what: `${i.retries.n.toLocaleString()} requests needed more than one provider attempt (${i.retries.extra_attempts.toLocaleString()} extra attempts), about ${Math.max(0, Math.round(i.retries.avg_latency_ms - i.retries.base_latency_ms)).toLocaleString()} ms slower on average.`,
      why: "Failed attempts are usually not billed, but they add waiting time. Frequent failovers point to an unhealthy provider key or deployment.",
      usdPerMonth: null, requests: i.retries.n, action: { label: "Check provider keys", href: "/credentials" },
    });
  return out.sort((a, b) => (b.usdPerMonth ?? -1) - (a.usdPerMonth ?? -1));
}
