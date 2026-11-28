"use client";

import Link from "next/link";
import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@gateway/ui/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@gateway/ui/components/ui/tabs";
import { GATEWAY } from "@/docs/shared";
import { DOCS_LINK, snippet, visibleLangs, type SnippetKind, type SnippetOpts } from "@/lib/code-snippets";

/** One snippet with a Copy button. The result is said in words ("Copied"), not only by an icon. */
function CodeBlock({ code, label }: { code: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try { await navigator.clipboard.writeText(code); setState("copied"); } catch { setState("failed"); }
    setTimeout(() => setState("idle"), 2500);
  }
  return (
    <div className="flex flex-col gap-2">
      <pre tabIndex={0} aria-label={label} className="max-h-96 overflow-auto rounded-lg border bg-secondary/40 p-3 text-xs leading-relaxed"><code>{code}</code></pre>
      <div className="flex items-center gap-3">
        <Button size="sm" variant="outline" onClick={copy} aria-label={`Copy code (${label})`}>{state === "copied" ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}Copy code</Button>
        <span role="status" className="text-sm text-muted-foreground">{state === "copied" ? "Copied." : state === "failed" ? "Could not copy: select the code and copy it by hand." : ""}</span>
      </div>
    </div>
  );
}

/**
 * "Use it in your code" (I1): the code a developer needs for one gateway feature, in Python, TypeScript and curl, with the real name filled in.
 * `collapsed` wraps it in a closed <details> so a busy page stays short. The key is always read from GATEWAY_API_KEY, never shown.
 */
export function UseInCode({ kind, opts, intro, collapsed = false, id }: { kind: SnippetKind; opts?: Partial<SnippetOpts>; intro?: React.ReactNode; collapsed?: boolean; id?: string }) {
  const full: SnippetOpts = { baseUrl: GATEWAY, ...opts };
  const docs = DOCS_LINK[kind];
  const body = (
    <div className="flex flex-col gap-3" data-testid={`use-in-code-${kind}`} id={id}>
      {intro && <p className="text-sm text-muted-foreground">{intro}</p>}
      <Tabs defaultValue="python">
        <TabsList aria-label="Language">{visibleLangs().map((l) => <TabsTrigger key={l.id} value={l.id}>{l.label}</TabsTrigger>)}</TabsList>
        {visibleLangs().map((l) => <TabsContent key={l.id} value={l.id}><CodeBlock code={snippet(kind, l.id, full)} label={`${l.label} code`} /></TabsContent>)}
      </Tabs>
      <p className="text-sm text-muted-foreground">Set <code>GATEWAY_API_KEY</code> to one of your API keys. More: <Link className="underline" href={docs.href}>{docs.label}</Link>.</p>
    </div>
  );
  if (!collapsed) return body;
  return (
    <details className="rounded-lg border p-3">
      <summary className="cursor-pointer text-sm font-medium">Use in your code</summary>
      <div className="mt-3">{body}</div>
    </details>
  );
}
