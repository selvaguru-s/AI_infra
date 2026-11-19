"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Receipt, Wallet } from "lucide-react";
import { startCheckout } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { TableFrame, TextInput, Tone } from "@/components/form";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type Pricing = { markup_pct: number; byok_fee_pct: number; free_credit_usd: number; min_topup_usd: number; max_topup_usd: number; enforced: boolean };
export type LedgerRow = { id: number; kind: string; amount_micro: number; balance_after_micro: number; ref: string | null; created_at: string };
export type PaymentRow = { id: string; amount_cents: number; status: string; provider_ref: string; receipt_no: number; created_at: string; completed_at: string | null; failure_reason: string | null };

export const money = (micro: number) => `${micro < 0 ? "-" : ""}$${(Math.abs(micro) / 1e6).toFixed(Math.abs(micro) >= 10_000 || micro === 0 ? 2 : 6)}`;
const KIND: Record<string, string> = { free_credit: "Welcome credit", topup: "Top-up", usage: "Usage", refund: "Refund", adjustment: "Adjustment" };
const STATUS: Record<string, "good" | "bad" | "warn" | "neutral"> = { succeeded: "good", failed: "bad", pending: "warn", refunded: "neutral" };
const when = (s: string) => new Date(s).toISOString().slice(0, 16).replace("T", " ");

export function BillingView({ orgId, pricing, balanceMicro, ledger, payments, canTopUp, isPlatformAdmin }: {
  orgId: string; pricing: Pricing | null; balanceMicro: number; ledger: LedgerRow[]; payments: PaymentRow[]; canTopUp: boolean; isPlatformAdmin: boolean;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState(String(pricing?.min_topup_usd ?? 10));
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const enforced = pricing?.enforced ?? false;

  const checkout = () =>
    start(async () => {
      const usd = Number(amount);
      if (!Number.isFinite(usd) || usd <= 0) return setFlash({ kind: "danger", text: "Enter an amount." });
      const r = await startCheckout(orgId, usd);
      if (!r.ok) return setFlash({ kind: "danger", text: r.error });
      router.push(`/billing/checkout/${r.ref}`);
    });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader
        title="Billing"
        description="Prepaid credit. Requests are paid from your balance; a request is refused with HTTP 402 when it runs out."
        actions={isPlatformAdmin ? <><Button asChild variant="outline" size="sm"><Link href="/admin/billing">Platform pricing</Link></Button><Button asChild variant="outline" size="sm"><Link href="/admin/catalog">Catalog</Link></Button></> : undefined}
      />
      <FlashAlert flash={flash} />

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="bg-primary text-primary-foreground">
          <CardHeader><CardTitle className="flex items-center gap-2 text-sm font-medium"><Wallet className="size-4" aria-hidden />Credit balance</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-2">
            <div className="font-mono text-4xl font-semibold tracking-tight" data-testid="balance">{money(balanceMicro)}</div>
            {!enforced && <p className="text-sm">Credit is not enforced for this organization yet: requests are not charged or blocked.</p>}
            {enforced && balanceMicro <= 0 && <Tone tone="bad" className="w-fit">Out of credit: requests are refused</Tone>}
          </CardContent>
        </Card>
        <Card className="md:col-span-2">
          <CardHeader><CardTitle>Add credit</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            {canTopUp ? (
              <div className="flex flex-wrap items-end gap-3">
                <TextInput label="Amount (USD)" value={amount} onChange={setAmount} inputMode="decimal" className="w-40" />
                <Button onClick={checkout} disabled={pending}>Continue to payment</Button>
                {pricing && <span className="pb-2 text-xs text-muted-foreground">${pricing.min_topup_usd} to ${pricing.max_topup_usd} per top-up</span>}
              </div>
            ) : <p className="text-sm text-muted-foreground">Only owners, admins and billing members can add credit.</p>}
            {pricing && (
              <p className="text-sm text-muted-foreground">
                Pricing: provider cost + <b className="text-foreground">{pricing.markup_pct}%</b> when our provider keys serve the request; {pricing.byok_fee_pct > 0 ? <><b className="text-foreground">{pricing.byok_fee_pct}%</b> platform fee</> : "no fee"} when you use your own keys. Cached responses are free.
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      <section className="flex flex-col gap-3" aria-labelledby="payments-h">
        <h2 id="payments-h" className="text-lg font-semibold tracking-tight">Payments</h2>
        <TableFrame>
          <Table aria-label="Payments">
            <TableHeader><TableRow><TableHead>Receipt</TableHead><TableHead>Date</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
            <TableBody>
              {payments.length === 0 && <TableRow><TableCell colSpan={4}><EmptyState icon={Receipt} title="No payments yet" hint="Add credit above and your payments will be listed here." /></TableCell></TableRow>}
              {payments.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>{p.status === "pending" ? <Link className="underline underline-offset-4" href={`/billing/checkout/${p.provider_ref}`}>#{p.receipt_no}</Link> : `#${p.receipt_no}`}</TableCell>
                  <TableCell className="font-mono text-xs">{when(p.created_at)}</TableCell>
                  <TableCell className="text-right font-mono">${(p.amount_cents / 100).toFixed(2)}</TableCell>
                  <TableCell><Tone tone={STATUS[p.status] ?? "neutral"}>{p.status}</Tone>{p.failure_reason ? <span className="ml-2 text-xs text-muted-foreground">{p.failure_reason}</span> : null}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="ledger-h">
        <h2 id="ledger-h" className="text-lg font-semibold tracking-tight">Credit history</h2>
        <TableFrame>
          <Table aria-label="Credit history">
            <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Amount</TableHead><TableHead className="text-right">Balance</TableHead><TableHead>Note</TableHead></TableRow></TableHeader>
            <TableBody>
              {ledger.length === 0 && <TableRow><TableCell colSpan={5}><EmptyState icon={Wallet} title="No credit activity yet" hint="Top-ups, welcome credit and usage charges show up here." /></TableCell></TableRow>}
              {ledger.map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="font-mono text-xs">{when(l.created_at)}</TableCell>
                  <TableCell>{KIND[l.kind] ?? l.kind}</TableCell>
                  <TableCell className="text-right font-mono">{l.amount_micro > 0 ? "+" : ""}{money(l.amount_micro)}</TableCell>
                  <TableCell className="text-right font-mono">{money(l.balance_after_micro)}</TableCell>
                  <TableCell className="text-muted-foreground">{l.ref ?? ""}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      </section>
    </div>
  );
}
