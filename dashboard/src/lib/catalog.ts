import "server-only";
import { cookies } from "next/headers";
import { ORG_COOKIE } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

/**
 * The public model catalog (Supabase `model_catalog`). Works signed out (anon: platform default markup) and signed in (the
 * current org's own markup and its private models). The org id comes from the org cookie, which is only a PREFERENCE:
 * `model_catalog` itself checks membership, so a forged cookie just yields the default prices.
 */
export type ModelRoute = { provider: string; priority: number; input: number; output: number; cached: number | null; region: string; trainsOnData: boolean; priceVerified: boolean };
export type CatalogModel = {
  id: string; name: string; vendor: string | null; family: string | null; description: string | null; released: string | null; status: string;
  capabilities: Record<string, boolean>; context: number; maxOutput: number | null; ownedByOrg: boolean;
  routes: ModelRoute[]; fromInput: number; fromOutput: number; fromCached: number | null;
  lifecycle: "ga" | "preview"; version: string | null; inputs: string[]; outputs: string[]; maxInput: number | null; trainingCutoff: string | null;
  pricesVerified: boolean; // every route has a checked price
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
};

export const CAPABILITY_LABEL: Record<string, string> = {
  chat: "Chat", streaming: "Streaming", tools: "Tools", vision: "Vision", json: "JSON", reasoning: "Reasoning", embeddings: "Embeddings",
};

export async function loadCatalog(): Promise<Catalog> {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getClaims();
  const signedIn = !!auth?.claims?.sub;
  let orgId = signedIn ? (await cookies()).get(ORG_COOKIE)?.value ?? null : null;
  if (signedIn && !orgId) {
    // no org chosen yet: the app falls back to the first membership, so the catalog does too
    const { data: first } = await supabase.from("org_members").select("org_id").eq("user_id", auth!.claims.sub).order("created_at").limit(1).maybeSingle();
    orgId = (first?.org_id as string | undefined) ?? null;
  }
  const { data, error } = await supabase.rpc("model_catalog", orgId ? { p_org: orgId } : {});
  if (error) throw new Error(`model catalog: ${error.message}`);
  const rows = (data ?? []) as Row[];
  const byId = new Map<string, CatalogModel>();
  for (const r of rows) {
    let m = byId.get(r.public_name);
    if (!m) {
      m = {
        id: r.public_name, name: r.display_name, vendor: r.vendor, family: r.family, description: r.description, released: r.released_at, status: r.status,
        capabilities: r.capabilities ?? {}, context: r.context_length, maxOutput: r.max_output_tokens, ownedByOrg: r.owned_by_org,
        routes: [], fromInput: Infinity, fromOutput: Infinity, fromCached: null,
        lifecycle: r.lifecycle ?? "ga", version: r.version, inputs: r.input_modalities ?? ["text"], outputs: r.output_modalities ?? ["text"],
        maxInput: r.max_input_tokens, trainingCutoff: r.training_cutoff, pricesVerified: true,
      };
      byId.set(r.public_name, m);
    }
    const route: ModelRoute = {
      provider: r.provider, priority: r.priority, input: Number(r.input_price), output: Number(r.output_price),
      cached: r.cached_input_price === null ? null : Number(r.cached_input_price), region: r.region, trainsOnData: r.trains_on_data,
      priceVerified: !!r.price_verified,
    };
    if (!route.priceVerified) m.pricesVerified = false;
    m.routes.push(route);
    m.fromInput = Math.min(m.fromInput, route.input);
    m.fromOutput = Math.min(m.fromOutput, route.output);
    if (route.cached !== null) m.fromCached = m.fromCached === null ? route.cached : Math.min(m.fromCached, route.cached);
  }
  return { viewer: { signedIn, orgId }, markupPct: rows.length ? Number(rows[0].markup_pct) : 0, models: [...byId.values()] };
}

/** Joins the catch-all route segments back into a model id (ids may contain "/"). */
export function idFromSegments(segments: string[]): string {
  return segments.map((s) => decodeURIComponent(s)).join("/");
}

export const fmtPrice = (usd: number | null) => (usd === null || !Number.isFinite(usd) ? "—" : usd === 0 ? "Free" : `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`);
export const fmtTokens = (n: number | null) => (n === null ? "—" : n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/** How a provider is named to people. */
export const PROVIDER_LABEL: Record<string, string> = {
  "azure-openai": "Azure OpenAI", openai: "OpenAI", anthropic: "Anthropic", google: "Google Gemini", deepseek: "DeepSeek", bedrock: "Amazon Bedrock",
};
export const providerName = (p: string) => PROVIDER_LABEL[p] ?? p;
