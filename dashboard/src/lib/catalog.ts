import "server-only";
import { cookies } from "next/headers";
import { ORG_COOKIE } from "@/lib/data";
import { pickerModels } from "@/lib/models-list";
import { createClient } from "@/lib/supabase/server";

/**
 * The public model catalog (Supabase `model_catalog`). Works signed out (anon: platform default markup) and signed in (the
 * current org's own markup and its private models). The org id comes from the org cookie, which is only a PREFERENCE:
 * `model_catalog` itself checks membership, so a forged cookie just yields the default prices.
 */
export type ModelRoute = { routeId: string; provider: string; providerName: string; providerBadge: string; priority: number; input: number; output: number; cached: number | null; region: string; trainsOnData: boolean; priceVerified: boolean;
  priceUnit: string; unitPrice: number | null; // priceUnit "token" = input/output per 1M tokens; else unitPrice is per image, second, 1K characters or hour
  callable: boolean; // false = listed in the catalog but no deployment serves it yet ("Not deployed yet")
};
export type CatalogModel = {
  id: string; name: string; vendor: string | null; family: string | null; description: string | null; released: string | null; status: string;
  capabilities: Record<string, boolean>; context: number; maxOutput: number | null; ownedByOrg: boolean;
  routes: ModelRoute[]; fromInput: number; fromOutput: number; fromCached: number | null;
  lifecycle: "ga" | "preview"; version: string | null; inputs: string[]; outputs: string[]; maxInput: number | null; trainingCutoff: string | null;
  pricesVerified: boolean; // every route has a checked price
  kind: string; retiresAt: string | null;
};
export type Viewer = { signedIn: boolean; orgId: string | null };
export type Catalog = { viewer: Viewer; markupPct: number; models: CatalogModel[] };

type Row = {
  public_name: string; display_name: string; vendor: string | null; family: string | null; description: string | null; released_at: string | null; status: string;
  capabilities: Record<string, boolean>; context_length: number; max_output_tokens: number | null; owned_by_org: boolean;
  provider: string; priority: number; input_price: number | string; output_price: number | string; cached_input_price: number | string | null; region: string; trains_on_data: boolean;
  markup_pct: number | string;
  lifecycle: "ga" | "preview"; version: string | null; input_modalities: string[] | null; output_modalities: string[] | null;
  max_input_tokens: number | null; training_cutoff: string | null; price_verified: boolean;
  route_id: string; provider_name: string | null; provider_badge: string | null;
  kind: string | null; retires_at: string | null; price_unit: string | null; unit_price: number | string | null; deployed: boolean | null;
};

export const CAPABILITY_LABEL: Record<string, string> = {
  chat: "Chat", streaming: "Streaming", tools: "Tools", vision: "Vision", json: "JSON", reasoning: "Reasoning", embeddings: "Embeddings",
};

/** `planned: true` also lists the routes nobody can call yet (imported Foundry models without a deployment); only the Models pages ask for that. */
export async function loadCatalog(opts: { planned?: boolean; orgId?: string } = {}): Promise<Catalog> {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getClaims();
  const signedIn = !!auth?.claims?.sub;
  let orgId = signedIn ? opts.orgId ?? (await cookies()).get(ORG_COOKIE)?.value ?? null : null; // opts.orgId: the page already knows its org (model_catalog still checks membership)
  if (signedIn && !orgId) {
    // no org chosen yet: the app falls back to the first membership, so the catalog does too
    const { data: first } = await supabase.from("org_members").select("org_id").eq("user_id", auth!.claims.sub).order("created_at").limit(1).maybeSingle();
    orgId = (first?.org_id as string | undefined) ?? null;
  }
  const args = orgId ? { p_org: orgId } : {};
  const [callableRes, plannedRes] = await Promise.all([
    supabase.rpc("model_catalog", args),
    opts.planned ? supabase.rpc("model_catalog_planned", args) : Promise.resolve({ data: [], error: null }),
  ]);
  if (callableRes.error) throw new Error(`model catalog: ${callableRes.error.message}`);
  if (plannedRes.error) throw new Error(`model catalog (planned): ${plannedRes.error.message}`);
  const rows = (callableRes.data ?? []) as Row[];
  const plannedRows = (plannedRes.data ?? []) as Row[];
  const byId = new Map<string, CatalogModel>();
  const add = (r: Row, callable: boolean) => {
    let m = byId.get(r.public_name);
    if (!m) {
      m = {
        id: r.public_name, name: r.display_name, vendor: r.vendor, family: r.family, description: r.description, released: r.released_at, status: r.status,
        capabilities: r.capabilities ?? {}, context: r.context_length, maxOutput: r.max_output_tokens, ownedByOrg: r.owned_by_org,
        routes: [], fromInput: Infinity, fromOutput: Infinity, fromCached: null,
        lifecycle: r.lifecycle ?? "ga", version: r.version, inputs: r.input_modalities ?? ["text"], outputs: r.output_modalities ?? ["text"],
        maxInput: r.max_input_tokens, trainingCutoff: r.training_cutoff, pricesVerified: true,
        kind: r.kind ?? "chat", retiresAt: r.retires_at,
      };
      byId.set(r.public_name, m);
    }
    const route: ModelRoute = {
      routeId: r.route_id, provider: r.provider, providerName: r.provider_name ?? r.provider, providerBadge: r.provider_badge ?? r.provider.slice(0, 2).toUpperCase(), priority: r.priority, input: Number(r.input_price), output: Number(r.output_price),
      cached: r.cached_input_price === null ? null : Number(r.cached_input_price), region: r.region, trainsOnData: r.trains_on_data,
      priceVerified: !!r.price_verified,
      priceUnit: r.price_unit ?? "token", unitPrice: r.unit_price === null || r.unit_price === undefined ? null : Number(r.unit_price),
      callable: callable && r.deployed !== false,
    };
    if (!route.priceVerified) m.pricesVerified = false;
    m.routes.push(route);
  };
  for (const r of rows) add(r, true);
  for (const r of plannedRows) add(r, false);
  for (const m of byId.values()) {
    m.routes.sort((a, b) => Number(b.callable) - Number(a.callable) || a.priority - b.priority); // callable routes first, in failover order
    const from = m.routes.some((r) => r.callable) ? m.routes.filter((r) => r.callable) : m.routes;
    for (const r of from) {
      m.fromInput = Math.min(m.fromInput, r.input);
      m.fromOutput = Math.min(m.fromOutput, r.output);
      if (r.cached !== null) m.fromCached = m.fromCached === null ? r.cached : Math.min(m.fromCached, r.cached);
    }
  }
  return { viewer: { signedIn, orgId }, markupPct: rows.length || plannedRows.length ? Number((rows[0] ?? plannedRows[0]).markup_pct) : 0, models: [...byId.values()] };
}

/** Joins the catch-all route segments back into a model id (ids may contain "/"). */
export function idFromSegments(segments: string[]): string {
  return segments.map((s) => decodeURIComponent(s)).join("/");
}

export const fmtPrice = (usd: number | null) => (usd === null || !Number.isFinite(usd) ? "—" : usd === 0 ? "Free" : `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`);
export const fmtTokens = (n: number | null) => (n === null ? "—" : n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/** The models a picker offers for this organization (see pickerModels): callable ones plus the ones saved settings already use (`keep`). */
export async function loadPickerModels(orgId: string, opts: { chatOnly?: boolean; keep?: (string | null | undefined)[] } = {}): Promise<CatalogModel[]> {
  const c = await loadCatalog({ orgId, planned: true });
  return pickerModels(c.models, { chatOnly: opts.chatOnly ?? true, keep: opts.keep });
}
