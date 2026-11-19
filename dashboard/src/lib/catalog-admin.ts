// Catalog admin (providers and provider offers): types, validation, ordering and filtering. Pure and client-safe: the database functions
// (migration 41) re-check everything, this file only gives people a clear message before a round trip.

export type Provider = {
  id: string; display_name: string; badge: string; website: string | null; kind: "built-in" | "other"; enabled: boolean; sort: number; notes: string | null; updated_at?: string;
};
/** One provider offer: a model served by one provider under that provider's own model id. `priority` 1 is tried first. */
export type AdminRoute = {
  id: string; model: string; provider: string; provider_model_id: string; priority: number;
  input_price: number | string; output_price: number | string; cached_input_price: number | string | null;
  region: string; trains_on_data: boolean; enabled: boolean; verified_at: string | null;
};
export type AdminModel = { id: string; public_name: string; display_name: string; vendor: string | null; enabled: boolean };
export type AdminCatalog = { providers: Provider[]; models: AdminModel[]; routes: AdminRoute[]; aliases: { alias: string; model: string; enabled: boolean }[] };

export const PROVIDER_ID = /^[a-z0-9_-]{1,40}$/;
export const BADGE = /^[A-Za-z0-9]{1,3}$/;
export const PROVIDER_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const REGION = /^[a-z0-9-]{1,40}$/;
export const MAX_PRICE = 10000;

export type ProviderForm = { id: string; displayName: string; badge: string; website: string; notes: string; enabled: boolean; sort: string };
export type OfferForm = {
  model: string; provider: string; providerModelId: string; input: string; output: string; cached: string; region: string;
  trainsOnData: boolean; enabled: boolean; verified: boolean;
};

export const emptyProviderForm = (): ProviderForm => ({ id: "", displayName: "", badge: "", website: "", notes: "", enabled: true, sort: "100" });
export const providerToForm = (p: Provider): ProviderForm => ({ id: p.id, displayName: p.display_name, badge: p.badge, website: p.website ?? "", notes: p.notes ?? "", enabled: p.enabled, sort: String(p.sort) });

export function validateProviderForm(f: ProviderForm, isNew: boolean): string | null {
  if (isNew && !PROVIDER_ID.test(f.id.trim())) return "The id is lowercase letters, digits, - and _ (at most 40), for example my-provider.";
  if (f.displayName.trim().length < 1 || f.displayName.trim().length > 60) return "Give the provider a name (1-60 characters).";
  if (f.badge.trim() !== "" && !BADGE.test(f.badge.trim())) return "The badge is 1 to 3 letters or digits.";
  if (f.website.trim() !== "" && !/^https:\/\/[A-Za-z0-9.-]+(\/.*)?$/.test(f.website.trim())) return "The website must start with https://";
  if (f.notes.length > 500) return "Notes are at most 500 characters.";
  const sort = Number(f.sort);
  if (f.sort.trim() === "" || !Number.isInteger(sort) || sort < 0 || sort > 10000) return "The order number is a whole number from 0 to 10000.";
  return null;
}

/** The JSON patch for platform_save_provider: only fields that make sense to send. */
export function providerPatch(f: ProviderForm, isNew: boolean): Record<string, unknown> {
  const p: Record<string, unknown> = { display_name: f.displayName.trim(), website: f.website.trim() === "" ? null : f.website.trim(), notes: f.notes.trim() === "" ? null : f.notes.trim(), enabled: f.enabled, sort: Number(f.sort) };
  if (f.badge.trim() !== "") p.badge = f.badge.trim();
  void isNew;
  return p;
}

export const emptyOfferForm = (): OfferForm => ({ model: "", provider: "", providerModelId: "", input: "", output: "", cached: "", region: "global", trainsOnData: false, enabled: true, verified: false });
export const offerToForm = (r: AdminRoute): OfferForm => ({
  model: r.model, provider: r.provider, providerModelId: r.provider_model_id, input: String(Number(r.input_price)), output: String(Number(r.output_price)),
  cached: r.cached_input_price === null ? "" : String(Number(r.cached_input_price)), region: r.region, trainsOnData: r.trains_on_data, enabled: r.enabled, verified: r.verified_at !== null,
});

const priceBad = (v: string, optional: boolean): boolean => {
  if (v.trim() === "") return !optional;
  const n = Number(v);
  return !Number.isFinite(n) || n < 0 || n > MAX_PRICE;
};

export function validateOfferForm(f: OfferForm, isNew: boolean): string | null {
  if (isNew && f.model === "") return "Choose the model.";
  if (isNew && f.provider === "") return "Choose the provider.";
  if (!PROVIDER_MODEL_ID.test(f.providerModelId.trim())) return "Enter the provider's own id for this model (letters, digits and . _ : / @ + -, no spaces).";
  if (priceBad(f.input, false) || priceBad(f.output, false) || priceBad(f.cached, true)) return `Prices are USD per 1M tokens, numbers between 0 and ${MAX_PRICE.toLocaleString("en-US")}. The cached price may stay empty.`;
  if (!REGION.test(f.region.trim())) return "The region is lowercase letters, digits and -, for example us, eu or global.";
  return null;
}

/** The JSON patch for platform_save_route. `verified` is sent explicitly: a price counts as checked only when the admin says so. */
export function offerPatch(f: OfferForm, isNew: boolean): Record<string, unknown> {
  const p: Record<string, unknown> = {
    provider_model_id: f.providerModelId.trim(), input_price: Number(f.input), output_price: Number(f.output),
    cached_input_price: f.cached.trim() === "" ? null : Number(f.cached), region: f.region.trim(), trains_on_data: f.trainsOnData, enabled: f.enabled, verified: f.verified,
  };
  if (isNew) { p.model = f.model; p.provider = f.provider; }
  return p;
}

/** A model's offers in failover order (priority 1 first). */
export function offersByModel(routes: AdminRoute[]): Map<string, AdminRoute[]> {
  const m = new Map<string, AdminRoute[]>();
  for (const r of routes) m.set(r.model, [...(m.get(r.model) ?? []), r]);
  for (const list of m.values()) list.sort((a, b) => a.priority - b.priority);
  return m;
}

/** "tried first" / "fallback #n" among the offers that are switched ON; a switched-off offer is just "off". */
export function orderLabel(r: AdminRoute, siblings: AdminRoute[]): string {
  if (!r.enabled) return "off";
  const on = siblings.filter((s) => s.enabled).sort((a, b) => a.priority - b.priority);
  const i = on.findIndex((s) => s.id === r.id);
  return i <= 0 ? "tried first" : `fallback #${i}`;
}

export type OfferFilter = { q: string; provider: string; state: "all" | "on" | "off" | "unverified" };
export function filterOffers(routes: AdminRoute[], f: OfferFilter, modelNames: Map<string, string> = new Map()): AdminRoute[] {
  const needle = f.q.trim().toLowerCase();
  return routes.filter((r) => {
    if (f.provider !== "" && r.provider !== f.provider) return false;
    if (f.state === "on" && !r.enabled) return false;
    if (f.state === "off" && r.enabled) return false;
    if (f.state === "unverified" && r.verified_at !== null) return false;
    if (needle && !`${r.model} ${modelNames.get(r.model) ?? ""} ${r.provider} ${r.provider_model_id}`.toLowerCase().includes(needle)) return false;
    return true;
  });
}

/** Moves one id up (-1) or down (+1) in an ordered list; at the ends nothing changes. */
export function moveId(order: string[], id: string, dir: -1 | 1): string[] {
  const i = order.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= order.length) return order;
  const out = [...order];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

export function offerCounts(routes: AdminRoute[]): Record<string, { total: number; on: number }> {
  const out: Record<string, { total: number; on: number }> = {};
  for (const r of routes) {
    const c = (out[r.provider] ??= { total: 0, on: 0 });
    c.total += 1;
    if (r.enabled) c.on += 1;
  }
  return out;
}

export const priceText = (v: number | string | null): string => (v === null ? "—" : `$${Number(v)}`);
