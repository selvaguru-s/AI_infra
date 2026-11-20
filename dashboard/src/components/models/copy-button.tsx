"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@gateway/ui/components/ui/button";

/** Copies `text`; the icon turns into a check for a moment so the person sees it worked. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-7"
      aria-label={done ? "Copied" : label}
      onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}
    >
      {done ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </Button>
  );
}
