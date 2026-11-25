import { notFound } from "next/navigation";
import type { PlatformSettings } from "@/app/actions";
import { PriceSheet } from "@/components/admin/price-sheet";
import type { AdminCatalog } from "@/lib/catalog-admin";
import { requireOperator } from "@/lib/operator";

/** One sheet for every price: provider prices per offer (USD per 1M tokens, before markup) and the platform markup that customers pay on top. */
export default async function PricesPage() {
  const { supabase } = await requireOperator();
  const [cat, s] = await Promise.all([supabase.rpc("platform_list_catalog"), supabase.rpc("platform_get_settings")]);
  if (cat.error || !cat.data) throw new Error(`catalog: ${cat.error?.message ?? "no data"}`);
  const r = s.data as { default_markup_pct: number; default_byok_fee_pct: number; free_credit_usd: number; min_topup_usd: number; max_topup_usd: number; enforce_for_new_orgs: boolean } | null;
  if (!r) notFound();
  // Azure only (Z6), like the Catalog page: providers served by the Azure adapter and their offers.
  const all = cat.data as AdminCatalog;
  const providers = all.providers.filter((p) => p.adapter === "azure");
  const azureIds = new Set(providers.map((p) => p.id));
  const routes = all.routes.filter((x) => azureIds.has(x.provider));
  const settings: PlatformSettings = { markup: Number(r.default_markup_pct), byok: Number(r.default_byok_fee_pct), free: Number(r.free_credit_usd), min: Number(r.min_topup_usd), max: Number(r.max_topup_usd), enforce: !!r.enforce_for_new_orgs };
  return <PriceSheet routes={routes} models={all.models} providers={providers} settings={settings} />;
}
