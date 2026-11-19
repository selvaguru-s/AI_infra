"use client";

import { useState, useTransition } from "react";
import { checkCatalog } from "@/app/(app)/actions";
import { describeDiff, headline, summarize, type CatalogReport, type ProviderCheck } from "@/lib/catalog-check";
import { FlashAlert, type Flash } from "@/components/notice";
import { Tone } from "@/components/form";
import { Button } from "@/components/ui/button";

const NAME: Record<string, string> = { openai: "OpenAI", anthropic: "Anthropic", google: "Google Gemini", bedrock: "Amazon Bedrock" };

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="text-sm font-medium">{title}</h4>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {children}
    </div>
  );
}

function ProviderResult({ p }: { p: ProviderCheck }) {
  const s = summarize(p);
  return (
    <section className="flex flex-col gap-3 rounded-lg border p-4" aria-label={`${NAME[p.provider] ?? p.provider} check`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{NAME[p.provider] ?? p.provider}</h3>
        <Tone tone={s.tone}>{s.label}</Tone>
        {p.status === "ok" && <span className="text-xs text-muted-foreground">{p.listed} models listed by the provider · {p.checked} of our routes compared</span>}
      </div>
      {p.status !== "ok" && p.message && <p className="text-sm text-muted-foreground">{p.message}</p>}
      {p.notes.map((n) => <p key={n} className="text-sm text-muted-foreground">Note: {n}</p>)}
      {p.missing.length > 0 && (
        <Section title="Not found at the provider" hint="Requests to these routes will fail and fall back to the next provider. The id may have been renamed or retired.">
          <ul className="flex flex-col gap-1 text-sm">
            {p.missing.map((m) => <li key={`${m.model}|${m.provider_model_id}`}><span className="font-medium">{m.model}</span> <code className="text-xs">{m.provider_model_id}</code> <span className="text-muted-foreground">{m.priority > 1 ? `(fallback #${m.priority - 1})` : "(tried first)"}</span></li>)}
          </ul>
        </Section>
      )}
      {p.found_as.length > 0 && (
        <Section title="Found under a dated name" hint="Fine: the provider lists a dated version of this id.">
          <ul className="flex flex-col gap-1 text-sm">{p.found_as.map((f) => <li key={f.provider_model_id}><code className="text-xs">{f.provider_model_id}</code> → <code className="text-xs">{f.found_as}</code></li>)}</ul>
        </Section>
      )}
      {p.differs.length > 0 && (
        <Section title="Sizes that differ" hint="Informational: our numbers and the provider's disagree.">
          <ul className="flex flex-col gap-1 text-sm">{p.differs.map((d) => <li key={`${d.model}|${d.field}`}>{describeDiff(d)}</li>)}</ul>
        </Section>
      )}
      {p.extra_total > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">Offered by the provider but not in our catalog ({p.extra_total})</summary>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">{p.extra.map((e) => <li key={e.id}><code className="text-xs">{e.id}</code></li>)}</ul>
          {p.extra_total > p.extra.length && <p className="mt-1 text-xs text-muted-foreground">Showing the first {p.extra.length} of {p.extra_total}.</p>}
        </details>
      )}
    </section>
  );
}

/** Platform admin: compare our catalog with what each provider really lists. Read only: nothing is changed. */
export function CatalogCheckCard() {
  const [report, setReport] = useState<CatalogReport | null>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  function run() {
    setFlash(null);
    start(async () => {
      const r = await checkCatalog();
      if (r.ok) setReport(r.report);
      else setFlash({ kind: "danger", text: r.error });
    });
  }

  return (
    <section className="flex flex-col gap-3" aria-labelledby="check-h">
      <div>
        <h2 id="check-h" className="text-lg font-semibold tracking-tight">Check models against the providers</h2>
        <p className="text-sm text-muted-foreground">
          Asks each provider which models it really offers (with our own keys) and compares that with our catalog: ids that no longer exist, and models we do not list yet.
          Read only, nothing is changed. Prices are not checked: providers do not publish them through their API.
        </p>
      </div>
      <FlashAlert flash={flash} />
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={run} disabled={pending}>{pending ? "Asking the providers…" : report ? "Check again" : "Check models"}</Button>
        {report && <span role="status" className="text-sm text-muted-foreground">{headline(report)} · {new Date(report.checked_at).toLocaleTimeString()}</span>}
      </div>
      {report && <div className="flex flex-col gap-3">{report.providers.map((p) => <ProviderResult key={p.provider} p={p} />)}</div>}
    </section>
  );
}
