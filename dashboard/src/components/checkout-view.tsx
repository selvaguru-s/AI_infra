"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { FlaskConical } from "lucide-react";
import { simulatePayment } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";

/** The development payment page. A real processor hosts this page itself; the buttons below send the same signed webhook it would. */
export function CheckoutView({ reference, amountCents, status, receiptNo }: { reference: string; amountCents: number; status: string; receiptNo: number }) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [done, setDone] = useState(status !== "pending");
  const act = (outcome: "succeeded" | "failed") =>
    start(async () => {
      const r = await simulatePayment(reference, outcome);
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
      if (r.ok) setDone(true);
    });
  const usd = `$${(amountCents / 100).toFixed(2)}`;
  return (
    <div className="mx-auto flex max-w-md flex-col gap-4">
      <PageHeader title="Checkout" description="Review the amount, then pay. Your credit is added as soon as the payment goes through." />
      <Alert><FlaskConical aria-hidden /><AlertTitle>Test payment: no real money moves.</AlertTitle></Alert>
      <FlashAlert flash={flash} />
      <Card>
        <CardHeader><CardTitle>Receipt #{receiptNo}</CardTitle></CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="font-mono text-4xl font-semibold tracking-tight" data-testid="checkout-amount">{usd}</div>
          {done ? (
            <Button onClick={() => router.push("/billing")}>Back to billing</Button>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => act("succeeded")} disabled={pending}>Pay {usd}</Button>
              <Button variant="outline" onClick={() => act("failed")} disabled={pending}>Simulate a declined card</Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
