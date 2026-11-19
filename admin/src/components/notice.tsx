"use client";

import { useEffect } from "react";
import { CircleAlert } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertTitle } from "@/components/ui/alert";

export type Flash = { kind: "success" | "danger"; text: string } | null;

/**
 * Feedback after an action. Successes are toasts (they confirm and get out of the way); errors stay on the page as an alert, so a
 * message like "Top-ups are between $10 and $1000" cannot vanish before it is read.
 */
export function FlashAlert({ flash }: { flash: Flash }) {
  useEffect(() => {
    if (flash?.kind === "success") toast.success(flash.text);
  }, [flash]);
  if (!flash || flash.kind === "success") return null;
  return (
    <Alert variant="destructive" role="alert" data-slot="alert-root">
      <CircleAlert aria-hidden />
      <AlertTitle className="line-clamp-none">{flash.text}</AlertTitle>
    </Alert>
  );
}
