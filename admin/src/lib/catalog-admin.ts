// Catalog admin (providers and provider offers): types, validation, ordering and filtering. Pure and client-safe: the database functions
// (migration 41) re-check everything, this file only gives people a clear message before a round trip.

export type Provider = {
  id: string; display_name: string; badge: string; website: string | null; kind: "built-in" | "other"; adapter?: "azure" | "selfhost" | null; enabled: boolean; sort: number; notes: string | null; updated_at?: string;
};
/** One provider offer: a model served by one provider under that provider's own model id. `priority` 1 is tried first. */
export type AdminRoute = {
  id: string; model: string; provider: string; provider_model_id: string; priority: number;
  input_price: number | string; output_price: number | string; cached_input_price: number | string | null;
  region: string; trains_on_data: boolean; enabled: boolean; verified_at: string | null;
  price_unit?: "token" | "image" | "second" | "1k_chars" | "hour"; unit_price?: number | string | null; deployed_at?: string | null; // platform_list_catalog returns them (migration 20261124000005)
};
export const CAPABILITIES = ["chat", "streaming", "tools", "vision", "json", "reasoning", "embeddings"] as const;
export const MODALITIES = ["text", "image", "audio", "video", "embedding", "file"] as const;
export type AdminModel = {
  id: string; public_name: string; display_name: string; vendor: string | null; family: string | null; description: string | null; released_at: string | null;
  status: "active" | "deprecated"; lifecycle: "ga" | "preview"; version: string | null; capabilities: Record<string, boolean>;
  context_length: number; max_output_tokens: number | null; max_input_tokens: number | null; input_modalities: string[]; output_modalities: string[];
  training_cutoff: string | null; enabled: boolean;
  kind?: string; // chat, embeddings, image, ... (platform_list_catalog returns it; the form cannot change it yet)
};
/** One entry of the change history (platform_list_changes). */
export type Change = {
  id: number; at: string; actor_email: string | null; entity: "provider" | "model" | "route" | "alias"; row_id: string; label: string;
  action: "insert" | "update" | "enable" | "disable" | "reorder" | "delete"; before: Record<string, unknown> | null; after: Record<string, unknown> | null; note: string | null;
};
export type AdminCatalog = { providers: Provider[]; models: AdminModel[]; routes: AdminRoute[]; aliases: { alias: string; model: string; enabled: boolean }[] };

export const PROVIDER_ID = /^[a-z0-9_-]{1,40}$/;
export const BADGE = /^[A-Za-z0-9]{1,3}$/;
export const PROVIDER_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const REGION = /^[a-z0-9-]{1,40}$/;
export const MAX_PRICE = 10000;

/** type: an Azure resource (public models) or a self-hosted vLLM server (customers' own models only). Chosen when the provider is created. */
export type ProviderType = "azure" | "selfhost";
export type ProviderForm = { id: string; displayName: string; badge: string; website: string; notes: string; enabled: boolean; sort: string; type: ProviderType };
export const SELFHOST_ID = /^selfhost-[a-z0-9_-]{1,31}$/;
/** The environment variables that hold a provider's platform key and endpoint: the id in capitals with - as _. */
export const envNames = (id: string): { key: string; url: string } => { const p = id.trim().toUpperCase().replace(/-/g, "_"); return { key: `${p}_API_KEY`, url: `${p}_BASE_URL` }; };
export type OfferForm = {
  model: string; provider: string; providerModelId: string; input: string; output: string; cached: string; region: string;
  trainsOnData: boolean; enabled: boolean; verified: boolean;
};

export const emptyProviderForm = (): ProviderForm => ({ id: "", displayName: "", badge: "", website: "", notes: "", enabled: true, sort: "100", type: "azure" });
export const providerToForm = (p: Provider): ProviderForm => ({ id: p.id, displayName: p.display_name, badge: p.badge, website: p.website ?? "", notes: p.notes ?? "", enabled: p.enabled, sort: String(p.sort), type: p.adapter === "selfhost" ? "selfhost" : "azure" });

export function validateProviderForm(f: ProviderForm, isNew: boolean): string | null {
  if (isNew && f.type === "selfhost" && !SELFHOST_ID.test(f.id.trim())) return "A self-hosted server's id starts with selfhost- and has a name after it (lowercase letters, digits, - and _), for example selfhost-gpu1.";
  if (isNew && f.type === "azure" && f.id.trim().startsWith("selfhost-")) return "Ids that start with selfhost- are for self-hosted servers. Choose that type, or another id.";
  if (isNew && !PROVIDER_ID.test(f.id.trim())) return "The id is lowercase letters, digits, - and _ (at most 40), for example my-provider.";
  if (f.displayName.trim().length < 1 || f.displayName.trim().length > 60) return "Give the provider a name (1-60 characters).";
  if (f.badge.trim() !== "" && !BADGE.test(f.badge.trim())) return "The badge is 1 to 3 letters or digits.";
  if (f.website.trim() !== "" && !/^https:\/\/[A-Za-z0-9.-]+(\/.*)?$/.test(f.website.trim())) return "The website must start with https://";
  if (f.notes.length > 500) return "Notes are at most 500 characters.";
  const sort = Number(f.sort);
  if (f.sort.trim() === "" || !Number.isInteger(sort) || sort < 0 || sort > 10000) return "The order number is a whole number from 0 to 10000.";
  return null;
}

/** The JSON patch for platform_save_provider: only fields that make sense to send. A new provider is always an Azure resource. */
export function providerPatch(f: ProviderForm, isNew: boolean): Record<string, unknown> {
  const p: Record<string, unknown> = { display_name: f.displayName.trim(), website: f.website.trim() === "" ? null : f.website.trim(), notes: f.notes.trim() === "" ? null : f.notes.trim(), enabled: f.enabled, sort: Number(f.sort) };
  if (f.badge.trim() !== "") p.badge = f.badge.trim();
  if (isNew) p.adapter = f.type; // an Azure resource (public models, Z6) or a self-hosted vLLM server (customers' own models only, F11); set on creation only
  return p;
}

export const emptyOfferForm = (): OfferForm => ({ model: "", provider: "", providerModelId: "", input: "", output: "", cached: "", region: "global", trainsOnData: false, enabled: true, verified: false });
export const offerToForm = (r: AdminRoute): OfferForm => ({
  model: r.model, provider: r.provider, providerModelId: r.provider_model_id, input: String(Number(r.input_price)), output: String(Number(r.output_price)),
  cached: r.cached_input_price === null ? "" : String(Number(r.cached_input_price)), region: r.region, trainsOnData: r.trains_on_data, enabled: r.enabled, verified: r.verified_at !== null,
});

export const priceBad = (v: string, optional: boolean): boolean => {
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

export type OfferFilter = { q: string; provider: string; state: "all" | "on" | "off" | "unverified" | "noprice" };
export function filterOffers(routes: AdminRoute[], f: OfferFilter, modelNames: Map<string, string> = new Map()): AdminRoute[] {
  const needle = f.q.trim().toLowerCase();
  return routes.filter((r) => {
    if (f.provider !== "" && r.provider !== f.provider) return false;
    if (f.state === "on" && !r.enabled) return false;
    if (f.state === "off" && r.enabled) return false;
    if (f.state === "unverified" && r.verified_at !== null) return false;
    if (f.state === "noprice" && !(Number(r.input_price) === 0 && Number(r.output_price) === 0)) return false; // imported without a price: must be filled before it is switched on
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


// ---------------------------------------------------------------- models
export const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,98}$/;
export type ModelForm = {
  name: string; displayName: string; vendor: string; family: string; description: string; released: string; version: string; cutoff: string;
  context: string; maxInput: string; maxOutput: string; lifecycle: "ga" | "preview"; status: "active" | "deprecated";
  capabilities: Record<string, boolean>; inputs: string[]; outputs: string[]; enabled: boolean;
};
export const emptyModelForm = (): ModelForm => ({
  name: "", displayName: "", vendor: "", family: "", description: "", released: "", version: "", cutoff: "", context: "", maxInput: "", maxOutput: "", lifecycle: "ga", status: "active",
  capabilities: { chat: true, streaming: true }, inputs: ["text"], outputs: ["text"], enabled: true,
});
export const modelToForm = (m: AdminModel): ModelForm => ({
  name: m.public_name, displayName: m.display_name, vendor: m.vendor ?? "", family: m.family ?? "", description: m.description ?? "", released: m.released_at ?? "", version: m.version ?? "",
  cutoff: m.training_cutoff ?? "", context: String(m.context_length), maxInput: m.max_input_tokens === null ? "" : String(m.max_input_tokens),
  maxOutput: m.max_output_tokens === null ? "" : String(m.max_output_tokens), lifecycle: m.lifecycle, status: m.status, capabilities: { ...m.capabilities }, inputs: [...m.input_modalities],
  outputs: [...m.output_modalities], enabled: m.enabled,
});

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const whole = (v: string, optional: boolean): boolean => (v.trim() === "" ? optional : /^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 100_000_000);

export function validateModelForm(f: ModelForm, isNew: boolean): string | null {
  if (isNew && !MODEL_NAME.test(f.name.trim())) return "The name is lowercase letters, digits, . _ and - (no spaces, no slashes), for example gpt-6-mini. It cannot be changed later.";
  if (f.displayName.trim().length < 1 || f.displayName.trim().length > 100) return "Give the model a display name (1-100 characters).";
  if (!whole(f.context, false)) return "The context size is a whole number of tokens, for example 128000.";
  if (!whole(f.maxInput, true) || !whole(f.maxOutput, true)) return "Maximum input and output are whole numbers of tokens, or empty when unknown.";
  for (const d of [f.released, f.cutoff]) if (d.trim() !== "" && !DATE.test(d.trim())) return "Dates are written like 2026-03-31.";
  if (f.description.length > 1000) return "The description is at most 1000 characters.";
  if (f.inputs.length === 0 || f.outputs.length === 0) return "Choose at least one input type and one output type.";
  return null;
}

const txt = (v: string): string | null => (v.trim() === "" ? null : v.trim());
const num = (v: string): number | null => (v.trim() === "" ? null : Number(v));
/** The JSON patch for platform_save_model. The name is never in the patch (it is the key). */
export function modelPatch(f: ModelForm): Record<string, unknown> {
  return {
    display_name: f.displayName.trim(), vendor: txt(f.vendor), family: txt(f.family), description: txt(f.description), released_at: txt(f.released), version: txt(f.version),
    training_cutoff: txt(f.cutoff), context_length: Number(f.context), max_input_tokens: num(f.maxInput), max_output_tokens: num(f.maxOutput), lifecycle: f.lifecycle, status: f.status,
    capabilities: Object.fromEntries(CAPABILITIES.map((c) => [c, !!f.capabilities[c]])), input_modalities: f.inputs, output_modalities: f.outputs, enabled: f.enabled,
  };
}

export const capabilityList = (m: AdminModel): string[] => CAPABILITIES.filter((c) => m.capabilities?.[c]);

// ---------------------------------------------------------------- aliases
export const ALIAS = /^[a-z0-9][a-z0-9._-]{0,98}$/;
export function validateAliasForm(alias: string, model: string, isNew: boolean): string | null {
  if (isNew && !ALIAS.test(alias.trim())) return "The alias is lowercase letters, digits, . _ and - (no spaces, no slashes).";
  if (model === "") return "Choose the model this alias points to.";
  return null;
}

// ---------------------------------------------------------------- history
const NOISE = new Set(["updated_at", "updated_by", "price_updated_by", "created_at", "id", "model_id"]);
const FIELD_LABEL: Record<string, string> = {
  display_name: "Name", vendor: "Vendor", family: "Family", description: "Description", released_at: "Release date", status: "Status", lifecycle: "Stage", version: "Version",
  capabilities: "Capabilities", context_length: "Context size", max_output_tokens: "Maximum output", max_input_tokens: "Maximum input", input_modalities: "Inputs", output_modalities: "Outputs",
  training_cutoff: "Knowledge cutoff", enabled: "On", provider_model_id: "Provider's model id", input_price: "Input price", output_price: "Output price", cached_input_price: "Cache read price",
  region: "Region", trains_on_data: "May train on data", verified_at: "Price checked", badge: "Badge", website: "Website", notes: "Notes", sort: "List order", priority: "Priority",
};
export type FieldChange = { field: string; from: string; to: string };

/** One value in plain words (prices keep their dollar sign, switches say On/Off, a checked mark says Yes/No). */
export function showValue(field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (field === "verified_at") return "Yes";
  if (typeof v === "boolean") return v ? "On" : "Off";
  if (field.endsWith("_price")) return `$${Number(v)}`;
  if (Array.isArray(v)) return v.length === 0 ? "—" : v.join(", ");
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).filter(([, x]) => x === true).map(([k]) => k).join(", ") || "none";
  if (typeof v === "number") return v.toLocaleString("en-US");
  return String(v);
}

/** What changed between the two rows of a history entry, field by field, ignoring bookkeeping columns. */
export function changedFields(c: Pick<Change, "before" | "after">): FieldChange[] {
  const a = c.before ?? {}, b = c.after ?? {};
  const out: FieldChange[] = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (NOISE.has(k)) continue;
    if (JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null)) continue;
    const bothChecked = k === "verified_at";
    out.push({ field: FIELD_LABEL[k] ?? k, from: bothChecked ? (a[k] ? "Yes" : "No") : showValue(k, a[k]), to: bothChecked ? (b[k] ? "Yes" : "No") : showValue(k, b[k]) });
  }
  return out;
}

const ACTION_WORD: Record<Change["action"], string> = { insert: "Created", update: "Changed", enable: "Switched on", disable: "Switched off", reorder: "Provider order changed", delete: "Deleted" };
export const actionWord = (a: Change["action"]): string => ACTION_WORD[a];

/** "azure-openai → azure-eastus2" for a reorder entry. */
export function orderText(side: Record<string, unknown> | null): string {
  const order = (side?.order as { provider?: string }[] | undefined) ?? [];
  return order.map((o) => o.provider ?? "?").join(" → ") || "—";
}

/** The state a change left a row in: the row itself, without bookkeeping columns (a reorder: the provider order). */
function stateOf(c: Change): string {
  if (c.action === "reorder") return JSON.stringify(c.after?.order ?? null);
  const row = { ...(c.after ?? {}) };
  for (const k of ["updated_at", "updated_by", "price_updated_by"]) delete row[k];
  return JSON.stringify(Object.entries(row).sort(([x], [y]) => x.localeCompare(y)));
}

/**
 * An entry can be undone only while its item is still in the state that entry left it in (the database refuses otherwise). The newest entry of
 * an item always holds that item's current state, so this compares the two: after a newer change has itself been undone the older one becomes undoable again.
 */
export function isCurrentState(list: Change[], c: Change): boolean {
  let newest = c;
  for (const o of list) if (o.entity === c.entity && o.row_id === c.row_id && o.id > newest.id) newest = o;
  return newest.id === c.id || stateOf(newest) === stateOf(c);
}
export const canUndo = (list: Change[], c: Change): boolean => c.action !== "delete" && isCurrentState(list, c);


// ---------------------------------------------------------------- price sheet (module "Prices")
/** What one row of the price sheet holds while it is being edited (text, as typed). */
export type PriceEdit = { input: string; output: string; cached: string; verified: boolean };
/** Only routes priced per 1M tokens can be edited in the sheet; image, second, hour and 1K-character prices have their own unit price column. */
export const isTokenRoute = (r: AdminRoute): boolean => (r.price_unit ?? "token") === "token";
export const priceEditOf = (r: AdminRoute): PriceEdit => ({
  input: String(Number(r.input_price)), output: String(Number(r.output_price)), cached: r.cached_input_price === null ? "" : String(Number(r.cached_input_price)), verified: r.verified_at !== null,
});

/** A plain-words problem with an edited row, or null. The cached price may stay empty. */
export function priceEditProblem(e: PriceEdit): string | null {
  if (priceBad(e.input, false) || priceBad(e.output, false) || priceBad(e.cached, true)) return `Prices are numbers between 0 and ${MAX_PRICE.toLocaleString("en-US")} (USD per 1M tokens); the cache read price may stay empty.`;
  return null;
}

/**
 * The JSON patch for platform_save_route with ONLY what changed, or null when nothing did. `verified` is sent explicitly whenever anything changed:
 * the database clears "checked" on a changed price unless it is told to keep it, so a sheet row never leaves a price checked by accident.
 */
export function pricePatch(r: AdminRoute, e: PriceEdit): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  if (Number(e.input) !== Number(r.input_price)) patch.input_price = Number(e.input);
  if (Number(e.output) !== Number(r.output_price)) patch.output_price = Number(e.output);
  const was = r.cached_input_price === null ? null : Number(r.cached_input_price);
  const now = e.cached.trim() === "" ? null : Number(e.cached);
  if (now !== was) patch.cached_input_price = now;
  const priceChanged = Object.keys(patch).length > 0;
  if (priceChanged || e.verified !== (r.verified_at !== null)) patch.verified = e.verified;
  return Object.keys(patch).length === 0 ? null : patch;
}

/** The rows of the sheet that really changed, with their patches (rows whose text was typed back to the original are not changes). */
export function changedPriceRows(routes: AdminRoute[], edits: Map<string, PriceEdit>): { route: AdminRoute; edit: PriceEdit; patch: Record<string, unknown> }[] {
  const out: { route: AdminRoute; edit: PriceEdit; patch: Record<string, unknown> }[] = [];
  for (const r of routes) {
    const e = edits.get(r.id);
    const patch = e ? pricePatch(r, e) : null;
    if (e && patch) out.push({ route: r, edit: e, patch });
  }
  return out;
}

/** Checks a patch that arrives at the server action: only the four known keys, numbers in range, at least one key. */
export function validatePricePatch(patch: unknown): string | null {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return "Invalid price change.";
  const p = patch as Record<string, unknown>;
  const keys = Object.keys(p);
  if (keys.length === 0 || keys.some((k) => !["input_price", "output_price", "cached_input_price", "verified"].includes(k))) return "Invalid price change.";
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_PRICE;
  if (("input_price" in p && !num(p.input_price)) || ("output_price" in p && !num(p.output_price))) return `Prices are numbers between 0 and ${MAX_PRICE.toLocaleString("en-US")}.`;
  if ("cached_input_price" in p && p.cached_input_price !== null && !num(p.cached_input_price)) return `Prices are numbers between 0 and ${MAX_PRICE.toLocaleString("en-US")}.`;
  if ("verified" in p && typeof p.verified !== "boolean") return "Invalid price change.";
  return null;
}

/** What a customer pays per 1M tokens: the provider price plus the platform markup. Text with at least 2 and at most 4 decimals ("2.10", "0.0063"). */
export function customerPriceText(providerUsd: number, markupPct: number): string {
  if (!Number.isFinite(providerUsd) || !Number.isFinite(markupPct)) return "—";
  const s = (providerUsd * (1 + markupPct / 100)).toFixed(4).replace(/0+$/, "");
  const [whole, frac = ""] = s.split(".");
  return `${whole}.${frac.padEnd(2, "0")}`;
}
