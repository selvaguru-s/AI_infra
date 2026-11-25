// The public Models page, "by provider offer" view: one row per model AND provider, like other model lists. Pure and client-safe: it only
// reshapes what loadCatalog() already returns (a model with its provider routes in failover order) and does the filtering, sorting and paging.
import type { CatalogModel, ModelRoute } from "@/lib/catalog";

export type Offer = { key: string; model: CatalogModel; route: ModelRoute; order: string };
export type OfferSort = "model" | "provider" | "input" | "output" | "context" | "newest";
export const OFFER_SORTS: readonly (readonly [OfferSort, string])[] = [["model", "Model"], ["provider", "Provider"], ["input", "Input price"], ["output", "Output price"], ["context", "Context size"], ["newest", "Newest"]];
export const PAGE_SIZE = 50;

/** "tried first" for the first provider of a model, "fallback #n" for the others (routes come in failover order, switched-off offers are not in the list). */
export const orderText = (index: number): string => (index === 0 ? "tried first" : `fallback #${index}`);

/** Plain names of the model kinds (the Type filter and the badges). */
export const KIND_LABEL: Record<string, string> = {
  chat: "Chat", embeddings: "Embeddings", audio: "Audio chat", image: "Image", video: "Video", stt: "Speech to text", tts: "Text to speech", realtime: "Realtime", rerank: "Rerank", ocr: "Document (OCR)",
};
/** The kinds the gateway serves today (kept in sync with callableKind in gateway/internal/server/kinds.go). */
export const callableKind = (kind: string): boolean => kind === "chat" || kind === "embeddings";
export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? kind;

const UNIT_TEXT: Record<string, string> = { image: "per image", second: "per second", "1k_chars": "per 1K characters", hour: "per hour" };
/** "per image" etc. for a route that is not priced per token; "" for token routes. */
export const unitText = (r: Pick<ModelRoute, "priceUnit">): string => (r.priceUnit === "token" ? "" : UNIT_TEXT[r.priceUnit] ?? `per ${r.priceUnit}`);

/** Days from `now` to the retirement date (negative = already retired); null when no date is known. */
export function retiresInDays(retiresAt: string | null, now: Date): number | null {
  if (!retiresAt) return null;
  const t = Date.parse(`${retiresAt}T00:00:00Z`);
  return Number.isFinite(t) ? Math.floor((t - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) / 86_400_000) : null;
}
/** Badge text for a retirement date: "Retired" once past, "Retires 15 Feb 2027" otherwise, null when there is none. */
export function retirementText(retiresAt: string | null, now: Date): string | null {
  const d = retiresInDays(retiresAt, now);
  if (d === null) return null;
  if (d < 0) return "Retired";
  return `Retires ${new Date(`${retiresAt}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}`;
}

/** Text badges for an offer, never colour alone: the kind is not served yet, or the route has no deployment yet. */
export function availabilityBadges(m: Pick<CatalogModel, "kind">, r: Pick<ModelRoute, "callable">): string[] {
  const out: string[] = [];
  if (!callableKind(m.kind)) out.push("Not available yet");
  else if (!r.callable) out.push("Not deployed yet");
  return out;
}

export function offersOf(models: CatalogModel[]): Offer[] {
  const out: Offer[] = [];
  for (const m of models) {
    const routes = [...m.routes].sort((a, b) => Number(b.callable) - Number(a.callable) || a.priority - b.priority);
    let tried = 0; // only routes that can be called take part in failover
    for (const r of routes) out.push({ key: r.routeId || `${m.id}|${r.provider}|${r.priority}`, model: m, route: r, order: r.callable ? orderText(tried++) : "not tried yet" });
  }
  return out;
}

/** What a caller writes to pick this provider: "azure-eastus2/gpt-5". */
export const pinName = (o: Pick<Offer, "model" | "route">): string => `${o.route.provider}/${o.model.id}`;

export type OfferFilter = { q: string; vendor: string; stage: "all" | "ga" | "preview"; caps: string[]; provider: string; kind?: string };

export function filterOffers(offers: Offer[], f: OfferFilter): Offer[] {
  const needle = f.q.trim().toLowerCase();
  return offers.filter(({ model: m, route: r }) =>
    (!needle || [m.id, m.name, m.vendor ?? "", m.family ?? "", r.providerName, r.provider].some((s) => s.toLowerCase().includes(needle))) &&
    f.caps.every((c) => m.capabilities[c]) &&
    (f.vendor === "all" || (m.vendor ?? "Other") === f.vendor) &&
    (f.stage === "all" || m.lifecycle === f.stage) &&
    (f.provider === "all" || r.provider === f.provider) &&
    (!f.kind || f.kind === "all" || m.kind === f.kind));
}

/** Per-token prices sort by price; other units cannot be compared with them, so they go last. */
const sortPrice = (r: ModelRoute, side: "input" | "output"): number => (r.priceUnit === "token" ? r[side] : Number.POSITIVE_INFINITY);

export function sortOffers(offers: Offer[], sort: OfferSort): Offer[] {
  const by: Record<OfferSort, (a: Offer, b: Offer) => number> = {
    model: (a, b) => a.model.name.localeCompare(b.model.name) || a.route.priority - b.route.priority,
    provider: (a, b) => a.route.providerName.localeCompare(b.route.providerName) || a.model.name.localeCompare(b.model.name),
    input: (a, b) => sortPrice(a.route, "input") - sortPrice(b.route, "input") || a.model.name.localeCompare(b.model.name),
    output: (a, b) => sortPrice(a.route, "output") - sortPrice(b.route, "output") || a.model.name.localeCompare(b.model.name),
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

/**
 * The models a chat picker (Playground and the like) may offer: a chat model of a kind the gateway serves, with at least one route that is
 * deployed and switched on. Imported catalog models without a deployment are NOT offered, because a request for them fails. Sorted by family, then id.
 */
export function callableChatModels(models: CatalogModel[]): CatalogModel[] {
  return models
    .filter((m) => m.capabilities.chat && callableKind(m.kind) && m.routes.some((r) => r.callable))
    .sort((a, b) => (a.family ?? "").localeCompare(b.family ?? "") || a.id.localeCompare(b.id));
}

/**
 * The models a picker (agents, rules, evaluations, datasets, prompts, quality monitors, default models, key allowlists) offers: the ones that can be
 * called today (a served kind with at least one deployed, switched-on route), plus any model a saved setting ALREADY uses (`keep`), so opening a form
 * never silently drops a choice that was saved earlier. `chatOnly` limits it to chat models; without it embedding models are offered too.
 * Sorted by id. Models that are only imported (no deployment yet) are not offered.
 */
export function pickerModels(all: CatalogModel[], opts: { chatOnly: boolean; keep?: (string | null | undefined)[] }): CatalogModel[] {
  const keep = new Set((opts.keep ?? []).filter((x): x is string => typeof x === "string" && x !== ""));
  return all
    .filter((m) => (!opts.chatOnly || m.capabilities.chat) && ((callableKind(m.kind) && m.routes.some((r) => r.callable)) || keep.has(m.id)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** The model names a list of saved agents already uses: its fixed model, its backup models and its "only choose among these" limit. */
export function savedAgentModels(agents: { fixed_model?: string | null; fallbacks?: string[] | null; limits?: unknown }[]): string[] {
  const out: string[] = [];
  for (const a of agents) {
    if (a.fixed_model) out.push(a.fixed_model);
    out.push(...(a.fallbacks ?? []));
    const allowed = (a.limits as { allowed_models?: unknown } | null | undefined)?.allowed_models;
    if (Array.isArray(allowed)) out.push(...allowed.filter((x): x is string => typeof x === "string"));
  }
  return out;
}
