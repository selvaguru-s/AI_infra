"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@gateway/ui/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@gateway/ui/components/ui/tabs";

/** A code sample with a Copy button. The block is focusable so keyboard users can scroll long lines. */
export function CodeBlock({ code, lang, title }: { code: string; lang?: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the text is still selectable */
    }
  }
  return (
    <figure data-code-block className="not-prose overflow-hidden rounded-lg border bg-card">
      <figcaption className="flex items-center justify-between gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground">
        <span>{title ?? lang ?? "code"}</span>
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs" onClick={copy} aria-label={copied ? "Copied to clipboard" : `Copy ${title ?? lang ?? "code"}`} aria-live="polite">
          {copied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </figcaption>
      <pre tabIndex={0} aria-label={title ?? `${lang ?? "code"} sample`} className="overflow-x-auto p-4 text-[13px] leading-relaxed"><code data-lang={lang}>{code}</code></pre>
    </figure>
  );
}

export type Sample = { label: string; lang: string; code: string };

/** The same request in several languages: curl, Python, Node. */
export function CodeTabs({ samples, id }: { samples: Sample[]; id: string }) {
  return (
    <Tabs defaultValue={samples[0].label} className="not-prose" data-code-tabs={id}>
      <TabsList aria-label="Language">
        {samples.map((s) => <TabsTrigger key={s.label} value={s.label}>{s.label}</TabsTrigger>)}
      </TabsList>
      {samples.map((s) => (
        <TabsContent key={s.label} value={s.label}><CodeBlock code={s.code} lang={s.lang} title={`${s.label} example`} /></TabsContent>
      ))}
    </Tabs>
  );
}
