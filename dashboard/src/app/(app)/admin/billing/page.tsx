import { notFound } from "next/navigation";
import { PlatformBillingView, type OrgRow, type ScoreRow } from "@/components/platform-billing-view";
import { requireCap } from "@/lib/data";
import type { PlatformSettings } from "@/app/(app)/actions";
import { loadProviders, providerNames } from "@/lib/providers";
import { createClient } from "@/lib/supabase/server";

export default async function PlatformBillingPage() {
  await requireCap("members.view");
  const supabase = await createClient();
  const { data: isAdmin } = await supabase.rpc("is_platform_admin");
  if (isAdmin !== true) notFound(); // not a platform operator: the page does not exist for you
  const [s, orgs, scores, providers] = await Promise.all([supabase.rpc("platform_get_settings"), supabase.rpc("platform_list_orgs"), supabase.rpc("platform_list_scores"), loadProviders()]);
  const r = s.data as { default_markup_pct: number; default_byok_fee_pct: number; free_credit_usd: number; min_topup_usd: number; max_topup_usd: number; enforce_for_new_orgs: boolean } | null;
  if (!r) notFound();
  const settings: PlatformSettings = { markup: Number(r.default_markup_pct), byok: Number(r.default_byok_fee_pct), free: Number(r.free_credit_usd), min: Number(r.min_topup_usd), max: Number(r.max_topup_usd), enforce: r.enforce_for_new_orgs };
  return <PlatformBillingView settings={settings} orgs={(orgs.data ?? []) as OrgRow[]} scores={(scores.data ?? []) as ScoreRow[]} providerNames={providerNames(providers)} />;
}
