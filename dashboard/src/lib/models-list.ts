// The public Models page, "by provider offer" view: one row per model AND provider, like other model lists. Pure and client-safe: it only
// reshapes what loadCatalog() already returns (a model with its provider routes in failover order) and does the filtering, sorting and paging.
import type { CatalogModel, ModelRoute } from "@/lib/catalog";

export type Offer = { key: string; model: CatalogModel; route: ModelRoute; order: string };
export type OfferSort = "model" | "provider" | "input" | "output" | "context" | "newest";
export const OFFER_SORTS: readonly (readonly [OfferSort, string])[] = [["model", "Model"], ["provider", "Provider"], ["input", "Input price"], ["output", "Output price"], ["context", "Context size"], ["newest", "Newest"]];
export const PAGE_SIZE = 50;

/** "tried first" for the first provider of a model, "fallback #n" for the others (routes come in failover order, switched-off offers are not in the list). */
export const orderText = (index: number): string => (index === 0 ? "tried first" : `fallback #${index}`);

export function offersOf(models: CatalogModel[]): Offer[] {
  const out: Offer[] = [];
  for (const m of models) {
    const routes = [...m.routes].sort((a, b) => a.priority - b.priority);
    routes.forEach((r, i) => out.push({ key: r.routeId || `${m.id}|${r.provider}|${r.priority}`, model: m, route: r, order: orderText(i) }));
  }
  return out;
}

/** What a caller writes to pick this provider: "bedrock/claude-sonnet-5-5". */
export const pinName = (o: Pick<Offer, "model" | "route">): string => `${o.route.provider}/${o.model.id}`;

export type OfferFilter = { q: string; vendor: string; stage: "all" | "ga" | "preview"; caps: string[]; provider: string };

export function filterOffers(offers: Offer[], f: OfferFilter): Offer[] {
  const needle = f.q.trim().toLowerCase();
  return offers.filter(({ model: m, route: r }) =>
    (!needle || [m.id, m.name, m.vendor ?? "", m.family ?? "", r.providerName, r.provider].some((s) => s.toLowerCase().includes(needle))) &&
    f.caps.every((c) => m.capabilities[c]) &&
    (f.vendor === "all" || (m.vendor ?? "Other") === f.vendor) &&
    (f.stage === "all" || m.lifecycle === f.stage) &&
    (f.provider === "all" || r.provider === f.provider));
}

export function sortOffers(offers: Offer[], sort: OfferSort): Offer[] {
  const by: Record<OfferSort, (a: Offer, b: Offer) => number> = {
    model: (a, b) => a.model.name.localeCompare(b.model.name) || a.route.priority - b.route.priority,
    provider: (a, b) => a.route.providerName.localeCompare(b.route.providerName) || a.model.name.localeCompare(b.model.name),
    input: (a, b) => a.route.input - b.route.input || a.model.name.localeCompare(b.model.name),
    output: (a, b) => a.route.output - b.route.output || a.model.name.localeCompare(b.model.name),
    context: (a, b) => b.model.context - a.model.context || a.model.name.localeCompare(b.model.name),
    newest: (a, b) => (b.model.released ?? "").localeCompare(a.model.released ?? "") || a.model.name.localeCompare(b.model.name),
  };
  return [...offers].sort(by[sort]);
}

export function paginate<T>(list: T[], page: number, size = PAGE_SIZE): { items: T[]; page: number; pages: number; total: number } {
  const pages = Math.max(1, Math.ceil(list.length / size));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  return { items: list.slice((p - 1) * size, p * size), page: p, pages, total: list.length };
}

/** The page buttons to show: always the first and last, the current page with its neighbours, and "…" for the gaps. */
export function pageNumbers(page: number, pages: number): (number | "…")[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const keep = new Set([1, 2, pages - 1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages));
  const sorted = [...keep].sort((a, b) => a - b);
  const out: (number | "…")[] = [];
  sorted.forEach((n, i) => { if (i > 0 && n - sorted[i - 1] > 1) out.push("…"); out.push(n); });
  return out;
}

/** The stats row of the offers view. */
export function offerStats(models: CatalogModel[], offers: Offer[]): [string, number][] {
  return [
    ["Models", models.length],
    ["Providers", new Set(offers.map((o) => o.route.provider)).size],
    ["Offers", offers.length],
    ["Vision", models.filter((m) => m.capabilities.vision).length],
    ["Tool calling", models.filter((m) => m.capabilities.tools).length],
  ];
}
