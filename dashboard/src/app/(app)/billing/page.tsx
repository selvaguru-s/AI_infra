import { BillingView, type LedgerRow, type PaymentRow, type Pricing } from "@/components/billing-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function BillingPage() {
  const ctx = await requireCap("billing.view");
  const supabase = await createClient();
  const [pricing, balance, ledger, payments, admin] = await Promise.all([
    supabase.rpc("billing_pricing", { p_org: ctx.org.id }),
    supabase.from("org_balances").select("balance_micro").eq("org_id", ctx.org.id).maybeSingle(),
    supabase.from("credit_ledger").select("id, kind, amount_micro, balance_after_micro, ref, created_at").eq("org_id", ctx.org.id).order("id", { ascending: false }).limit(50),
    supabase.from("payments").select("id, amount_cents, status, provider_ref, receipt_no, created_at, completed_at, failure_reason").eq("org_id", ctx.org.id).order("created_at", { ascending: false }).limit(20),
    supabase.rpc("is_platform_admin"),
  ]);
  const p = (pricing.data as Pricing[] | null)?.[0] ?? null;
  return (
    <BillingView
      orgId={ctx.org.id}
      pricing={p}
      balanceMicro={Number(balance.data?.balance_micro ?? 0)}
      ledger={(ledger.data ?? []) as LedgerRow[]}
      payments={(payments.data ?? []) as PaymentRow[]}
      canTopUp={can(ctx.role, "org.settings") || ctx.role === "billing"}
      isPlatformAdmin={admin.data === true}
    />
  );
}
