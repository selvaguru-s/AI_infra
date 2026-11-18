// Module 3.13c: an agent's auto-mode limits (the `limits` column of model_profiles). The gateway reads the same four keys:
// max_input_price and max_output_price (USD per 1M tokens), max_latency_ms and allowed_models. An empty limit means "no limit".

export type Limits = { maxInputPrice: string; maxOutputPrice: string; maxLatencyMs: string; allowedModels: string[]; explorePct: string };
export const emptyLimits = (): Limits => ({ maxInputPrice: "", maxOutputPrice: "", maxLatencyMs: "", allowedModels: [], explorePct: "" });
export const MAX_EXPLORE_PCT = 10; // the gateway caps it at the same value (module 3.14b)

const MODEL = /^[a-z0-9@._:/-]{1,200}$/;
export const MAX_PRICE = 10000;
export const MAX_LATENCY_MS = 600000;
export const MAX_ALLOWED = 100;

/** Reads the stored JSON into form values (strings, so an empty box stays empty). Anything unexpected is ignored. */
export function limitsFromJson(raw: unknown): Limits {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? String(v) : "");
  return {
    maxInputPrice: n(o.max_input_price), maxOutputPrice: n(o.max_output_price), maxLatencyMs: n(o.max_latency_ms), explorePct: n(o.explore_pct),
    allowedModels: Array.isArray(o.allowed_models) ? o.allowed_models.filter((m): m is string => typeof m === "string" && MODEL.test(m)).slice(0, MAX_ALLOWED) : [],
  };
}

/** What to store: only the limits that are set. */
export function limitsToJson(l: Limits): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (l.maxInputPrice.trim() !== "") out.max_input_price = Number(l.maxInputPrice);
  if (l.maxOutputPrice.trim() !== "") out.max_output_price = Number(l.maxOutputPrice);
  if (l.maxLatencyMs.trim() !== "") out.max_latency_ms = Number(l.maxLatencyMs);
  if (l.allowedModels.length) out.allowed_models = [...new Set(l.allowedModels)];
  if (l.explorePct.trim() !== "") out.explore_pct = Number(l.explorePct);
  return out;
}

/** An error message for the first problem, or null. */
export function validateLimits(l: Limits): string | null {
  for (const [label, v] of [["Max input price", l.maxInputPrice], ["Max output price", l.maxOutputPrice]] as const) {
    if (v.trim() === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_PRICE) return `${label}: a number above 0 and up to ${MAX_PRICE} (USD per 1M tokens), or leave it empty.`;
  }
  if (l.maxLatencyMs.trim() !== "") {
    const n = Number(l.maxLatencyMs);
    if (!Number.isInteger(n) || n < 100 || n > MAX_LATENCY_MS) return `Max latency: a whole number of milliseconds from 100 to ${MAX_LATENCY_MS}, or leave it empty.`;
  }
  if (l.explorePct.trim() !== "") {
    const n = Number(l.explorePct);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_EXPLORE_PCT) return `Exploration: a share above 0 and up to ${MAX_EXPLORE_PCT} (%), or leave it empty.`;
  }
  if (l.allowedModels.length > MAX_ALLOWED || l.allowedModels.some((m) => !MODEL.test(m))) return `Allowed models: up to ${MAX_ALLOWED} valid model names.`;
  return null;
}

/** "output up to $15 per 1M · answers within 2000 ms · 3 allowed models", or "" when there are no limits. */
export function describeLimits(l: Limits): string {
  const parts: string[] = [];
  if (l.maxInputPrice) parts.push(`input up to $${l.maxInputPrice} per 1M`);
  if (l.maxOutputPrice) parts.push(`output up to $${l.maxOutputPrice} per 1M`);
  if (l.maxLatencyMs) parts.push(`p95 within ${l.maxLatencyMs} ms`);
  if (l.allowedModels.length) parts.push(`${l.allowedModels.length} allowed ${l.allowedModels.length === 1 ? "model" : "models"}`);
  if (l.explorePct) parts.push(`explores the runner-up on ${l.explorePct}%`);
  return parts.join(" · ");
}
