"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Card } from "@heroui/react";
import { simulatePayment } from "@/app/(app)/actions";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";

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
  return (
    <div className="mx-auto flex max-w-md flex-col gap-4">
      <PageHeader title="Checkout" description="Review the amount, then pay. Your credit is added as soon as the payment goes through." />
      <Alert status="warning"><Alert.Indicator /><Alert.Content><Alert.Title>Test payment: no real money moves.</Alert.Title></Alert.Content></Alert>
      <FlashAlert flash={flash} />
      <Card>
        <Card.Header><Card.Title>Receipt #{receiptNo}</Card.Title></Card.Header>
        <Card.Content className="flex flex-col gap-3">
          <div className="font-display text-4xl font-semibold tracking-tight" data-testid="checkout-amount">${(amountCents / 100).toFixed(2)}</div>
          {done ? (
            <Button onPress={() => router.push("/billing")}>Back to billing</Button>
          ) : (
            <div className="flex gap-2">
              <Button onPress={() => act("succeeded")} isDisabled={pending}>Pay ${(amountCents / 100).toFixed(2)}</Button>
              <Button variant="secondary" onPress={() => act("failed")} isDisabled={pending}>Simulate a declined card</Button>
            </div>
          )}
        </Card.Content>
      </Card>
    </div>
  );
}
