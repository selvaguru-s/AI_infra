import { notFound } from "next/navigation";
import { CheckoutView } from "@/components/checkout-view";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

export default async function CheckoutPage({ params }: { params: Promise<{ ref: string }> }) {
  await requireCap("billing.view");
  const { ref } = await params;
  const supabase = await createClient();
  const { data: pay } = await supabase.from("payments").select("amount_cents, status, receipt_no").eq("provider", "dummy").eq("provider_ref", ref).maybeSingle();
  if (!pay) notFound();
  return <CheckoutView reference={ref} amountCents={pay.amount_cents} status={pay.status} receiptNo={Number(pay.receipt_no)} />;
}
