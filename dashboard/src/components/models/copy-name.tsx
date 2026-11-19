"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

/** A small button that copies `text` (for example "bedrock/claude-sonnet-5-5"). It says "Copied" for a moment, in words as well as by icon. */
export function CopyName({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (t.current) clearTimeout(t.current); }, []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      if (t.current) clearTimeout(t.current);
      t.current = setTimeout(() => setDone(false), 1600);
    } catch {
      /* clipboard blocked: nothing to do, the name is visible next to the button */
    }
  }
  return (
    <button type="button" onClick={copy} aria-label={label ?? `Copy ${text}`} className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2">
      {done ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
      <span role="status" className="sr-only">{done ? "Copied" : ""}</span>
    </button>
  );
}
