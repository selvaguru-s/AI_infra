// Client-safe cache math (module 3.4c); lib/usage.ts is server-only.

/** Share of requests answered by any cache layer; null without requests. */
export function hitRate(r: { requests: number; exactHits: number; semanticHits: number }): number | null {
  return r.requests > 0 ? (r.exactHits + r.semanticHits) / r.requests : null;
}

export function pct(x: number | null): string {
  if (x === null) return "—";
  const v = x * 100;
  return `${v > 0 && v < 0.1 ? "<0.1" : v.toFixed(1)}%`;
}
