// Module 3.12b: the model advisor's rules, pure (no I/O) so they can be tested against worked examples.
// For each (use case, model) a project actually uses, find other models that are either
//   cheaper:  quality within 0.02 of the current model AND at least 30% cheaper, or
//   better:   quality at least 0.05 higher AND at a similar cost (at most 10% more).
// It only acts on the tenant's own data (decision D8): the CURRENT model needs at least 30 scored samples for that use case,
// otherwise the card says "not enough data: run an eval" and offers no options.

export const QUALITY_TOLERANCE = 0.02;
export const MIN_SAVING = 0.3;
export const QUALITY_GAIN = 0.05;
export const SIMILAR_COST = 1.1;
export const MIN_SAMPLES = 30;
export const MIN_REQUESTS = 20; // a use case with fewer requests in 30 days is not worth a card
export const MAX_OPTIONS = 3;
const EPS = 1e-9;

/** What the request log says one (use case, model) cost over the last 30 days. */
export type Line = { useCase: string; model: string; requested: string; requests: number; promptTokens: number; completionTokens: number; costUsd: number };
/** A model's price to this tenant (USD per 1M tokens, markup included) and what it can do. */
export type Price = { model: string; input: number; output: number; vision: boolean; tools: boolean };
/** The tenant's score row (model_scores_for): the blend, the tenant's own sample count and where it came from. */
export type Score = { model: string; task: string; quality: number; samples: number; source: "tenant" | "baseline"; verified: boolean };

export type Option = {
  kind: "cheaper" | "better";
  model: string;
  quality: number;
  qualityDelta: number;
  projectedUsd: number; // what the same traffic would have cost at list prices
  savingsUsd: number; // per month; negative when a better model costs a little more
  savingsPct: number; // 0..1 of the current cost
  measured: boolean; // true when the tenant has >= 30 scored samples of this model on this use case; otherwise it is an estimate from our baseline
};
export type Card = {
  useCase: string;
  model: string;
  requested: string; // the name apps send (a model rule on this name would change what runs)
  requests: number;
  costUsd: number;
  quality: number | null;
  samples: number;
  status: "ok" | "insufficient" | "unscored" | "no-options";
  options: Option[];
};

export const taskOf = (useCase: string): string => (useCase === "" ? "general" : useCase);

/** Cost of the same tokens at a model's list price. */
export function projectCost(l: Pick<Line, "promptTokens" | "completionTokens">, p: Pick<Price, "input" | "output">): number {
  return (l.promptTokens * p.input + l.completionTokens * p.output) / 1e6;
}

function scoreOf(scores: Map<string, Score>, model: string, task: string): Score | undefined {
  return scores.get(`${model}|${task}`) ?? scores.get(`${model}|general`);
}

export function buildCards(lines: Line[], prices: Price[], scoreRows: Score[]): Card[] {
  const scores = new Map(scoreRows.map((s) => [`${s.model}|${s.task}`, s]));
  const priceOf = new Map(prices.map((p) => [p.model, p]));
  const cards: Card[] = [];
  for (const l of lines) {
    if (l.requests < MIN_REQUESTS) continue;
    const task = taskOf(l.useCase);
    const base: Card = { useCase: l.useCase, model: l.model, requested: l.requested || l.model, requests: l.requests, costUsd: l.costUsd, quality: null, samples: 0, status: "unscored", options: [] };
    const cur = scoreOf(scores, l.model, task);
    if (!cur) { cards.push(base); continue; }
    base.quality = cur.quality;
    base.samples = cur.source === "tenant" ? cur.samples : 0;
    if (cur.source !== "tenant" || cur.samples < MIN_SAMPLES) { cards.push({ ...base, status: "insufficient" }); continue; }
    const curPrice = priceOf.get(l.model);
    const curProjected = curPrice ? projectCost(l, curPrice) : 0;
    if (!(curProjected > 0) || !(l.costUsd > 0)) { cards.push({ ...base, status: "no-options" }); continue; }
    const options: Option[] = [];
    for (const p of prices) {
      if (p.model === l.model) continue;
      if ((l.useCase === "vision" && !p.vision) || (l.useCase === "tool_use" && !p.tools)) continue;
      const s = scoreOf(scores, p.model, task);
      if (!s) continue;
      const projected = projectCost(l, p);
      const ratio = projected / curProjected;
      const delta = s.quality - cur.quality;
      const common = { model: p.model, quality: s.quality, qualityDelta: delta, projectedUsd: projected, savingsPct: 1 - ratio, savingsUsd: l.costUsd * (1 - ratio), measured: s.source === "tenant" && s.samples >= MIN_SAMPLES };
      if (delta >= -QUALITY_TOLERANCE - EPS && ratio <= 1 - MIN_SAVING + EPS) options.push({ kind: "cheaper", ...common });
      else if (delta >= QUALITY_GAIN - EPS && ratio <= SIMILAR_COST + EPS) options.push({ kind: "better", ...common });
    }
    // cheaper options first (most saved first), then better ones (largest gain first)
    options.sort((a, b) => (a.kind === b.kind ? (a.kind === "cheaper" ? b.savingsUsd - a.savingsUsd : b.qualityDelta - a.qualityDelta) : a.kind === "cheaper" ? -1 : 1) || a.model.localeCompare(b.model));
    const top = options.slice(0, MAX_OPTIONS);
    cards.push({ ...base, status: top.length ? "ok" : "no-options", options: top });
  }
  // biggest possible saving first, then cards that need an eval, then the rest
  const rank = (c: Card) => (c.status === "ok" ? 0 : c.status === "insufficient" ? 1 : 2);
  return cards.sort((a, b) => rank(a) - rank(b) || (b.options[0]?.savingsUsd ?? 0) - (a.options[0]?.savingsUsd ?? 0) || b.costUsd - a.costUsd);
}

export const totalSavings = (cards: Card[]): number => cards.reduce((s, c) => s + Math.max(0, c.options.find((o) => o.kind === "cheaper")?.savingsUsd ?? 0), 0);
