import { notFound } from "next/navigation";
import { PlatformBillingView, type OrgRow, type ScoreRow } from "@/components/platform-billing-view";
import type { PlatformSettings } from "@/app/actions";
import { requireOperator } from "@/lib/operator";
import { loadProviders, providerNames } from "@/lib/providers";

export default async function PlatformPricingPage() {
  const { supabase } = await requireOperator();
  const [s, orgs, scores, providers] = await Promise.all([supabase.rpc("platform_get_settings"), supabase.rpc("platform_list_orgs"), supabase.rpc("platform_list_scores"), loadProviders()]);
  const r = s.data as { default_markup_pct: number; default_byok_fee_pct: number; free_credit_usd: number; min_topup_usd: number; max_topup_usd: number; enforce_for_new_orgs: boolean } | null;
  if (!r) notFound();
  const settings: PlatformSettings = { markup: Number(r.default_markup_pct), byok: Number(r.default_byok_fee_pct), free: Number(r.free_credit_usd), min: Number(r.min_topup_usd), max: Number(r.max_topup_usd), enforce: r.enforce_for_new_orgs };
  return <PlatformBillingView settings={settings} orgs={(orgs.data ?? []) as OrgRow[]} scores={(scores.data ?? []) as ScoreRow[]} providerNames={providerNames(providers)} />;
}
