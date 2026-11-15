"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button, Card, Chip, Input, Label, Table, TextField } from "@heroui/react";
import { startCheckout } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { Receipt, Wallet } from "lucide-react";

export type Pricing = { markup_pct: number; byok_fee_pct: number; free_credit_usd: number; min_topup_usd: number; max_topup_usd: number; enforced: boolean };
export type LedgerRow = { id: number; kind: string; amount_micro: number; balance_after_micro: number; ref: string | null; created_at: string };
export type PaymentRow = { id: string; amount_cents: number; status: string; provider_ref: string; receipt_no: number; created_at: string; completed_at: string | null; failure_reason: string | null };

export const money = (micro: number) => `${micro < 0 ? "-" : ""}$${(Math.abs(micro) / 1e6).toFixed(Math.abs(micro) >= 10_000 || micro === 0 ? 2 : 6)}`;
const KIND: Record<string, string> = { free_credit: "Welcome credit", topup: "Top-up", usage: "Usage", refund: "Refund", adjustment: "Adjustment" };
const STATUS: Record<string, "success" | "danger" | "warning" | "default"> = { succeeded: "success", failed: "danger", pending: "warning", refunded: "default" };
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
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader
        title="Billing"
        description="Prepaid credit. Requests are paid from your balance; a request is refused with HTTP 402 when it runs out."
        actions={isPlatformAdmin ? <Link href="/admin/billing" className="text-sm text-accent hover:underline">Platform pricing →</Link> : undefined}
      />
      <FlashAlert flash={flash} />

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="rounded-[var(--radius-panel)] bg-accent text-accent-foreground">
          <Card.Header><Card.Title className="flex items-center gap-2 text-accent-foreground"><Wallet size={18} aria-hidden />Credit balance</Card.Title></Card.Header>
          <Card.Content>
            <div className="font-display text-4xl font-semibold tracking-tight" data-testid="balance">{money(balanceMicro)}</div>
            {!enforced && <p className="mt-2 text-sm">Credit is not enforced for this organization yet: requests are not charged or blocked.</p>}
            {enforced && balanceMicro <= 0 && <Chip color="danger" size="sm" className="mt-2">Out of credit: requests are refused</Chip>}
          </Card.Content>
        </Card>
        <Card className="md:col-span-2">
          <Card.Header><Card.Title>Add credit</Card.Title></Card.Header>
          <Card.Content className="flex flex-col gap-3">
            {canTopUp ? (
              <div className="flex flex-wrap items-end gap-3">
                <TextField value={amount} onChange={setAmount} className="w-40"><Label>Amount (USD)</Label><Input inputMode="decimal" /></TextField>
                <Button onPress={checkout} isDisabled={pending}>Continue to payment</Button>
                {pricing && <span className="text-xs text-muted">${pricing.min_topup_usd} to ${pricing.max_topup_usd} per top-up</span>}
              </div>
            ) : <p className="text-sm text-muted">Only owners, admins and billing members can add credit.</p>}
            {pricing && (
              <p className="text-sm text-muted">
                Pricing: provider cost + <b>{pricing.markup_pct}%</b> when our provider keys serve the request; {pricing.byok_fee_pct > 0 ? <><b>{pricing.byok_fee_pct}%</b> platform fee</> : "no fee"} when you use your own keys. Cached responses are free.
              </p>
            )}
          </Card.Content>
        </Card>
      </div>

      <Card>
        <Card.Header><Card.Title>Payments</Card.Title></Card.Header>
        <Card.Content>
          <Table.Root>
            <Table.ScrollContainer>
              <Table.Content aria-label="Payments">
                <Table.Header><Table.Column isRowHeader>Receipt</Table.Column><Table.Column>Date</Table.Column><Table.Column>Amount</Table.Column><Table.Column>Status</Table.Column></Table.Header>
                <Table.Body renderEmptyState={() => <EmptyState icon={Receipt} title="No payments yet" hint="Add credit above and your payments will be listed here." />}>
                  {payments.map((p) => (
                    <Table.Row key={p.id} id={p.id}>
                      <Table.Cell>{p.status === "pending" ? <Link className="underline" href={`/billing/checkout/${p.provider_ref}`}>#{p.receipt_no}</Link> : `#${p.receipt_no}`}</Table.Cell>
                      <Table.Cell>{when(p.created_at)}</Table.Cell>
                      <Table.Cell>${(p.amount_cents / 100).toFixed(2)}</Table.Cell>
                      <Table.Cell><Chip size="sm" color={STATUS[p.status] ?? "default"}>{p.status}</Chip>{p.failure_reason ? <span className="ml-2 text-xs text-muted">{p.failure_reason}</span> : null}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table.Root>
        </Card.Content>
      </Card>

      <Card>
        <Card.Header><Card.Title>Credit history</Card.Title></Card.Header>
        <Card.Content>
          <Table.Root>
            <Table.ScrollContainer>
              <Table.Content aria-label="Credit history">
                <Table.Header><Table.Column isRowHeader>Date</Table.Column><Table.Column>Type</Table.Column><Table.Column>Amount</Table.Column><Table.Column>Balance</Table.Column><Table.Column>Note</Table.Column></Table.Header>
                <Table.Body renderEmptyState={() => <EmptyState icon={Wallet} title="No credit activity yet" hint="Top-ups, welcome credit and usage charges show up here." />}>
                  {ledger.map((l) => (
                    <Table.Row key={l.id} id={String(l.id)}>
                      <Table.Cell>{when(l.created_at)}</Table.Cell>
                      <Table.Cell>{KIND[l.kind] ?? l.kind}</Table.Cell>
                      <Table.Cell className={l.amount_micro < 0 ? "" : "text-success"}>{l.amount_micro > 0 ? "+" : ""}{money(l.amount_micro)}</Table.Cell>
                      <Table.Cell>{money(l.balance_after_micro)}</Table.Cell>
                      <Table.Cell className="text-muted">{l.ref ?? ""}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table.Root>
        </Card.Content>
      </Card>
    </div>
  );
}
