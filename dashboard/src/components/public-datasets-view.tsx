"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Download, ExternalLink, Heart } from "lucide-react";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";
import { setPublicDatasetSuggestions } from "@/app/(app)/public-datasets-actions";
import { SORTS, USE_CASE_QUERIES, type PublicDataset, type Sort } from "@/lib/public-datasets";
import type { Suggestion } from "@/lib/public-datasets-store";

type Results = { ok: true; items: PublicDataset[] } | { ok: false; error: string } | null;
const n = (v: number) => v.toLocaleString("en-US");

/** One dataset as a shop card: name, what it is for, licence in words, popularity, and a link out. */
function DatasetCard({ d }: { d: PublicDataset }) {
  return (
    <li className="flex flex-col gap-2 rounded-lg border p-4 text-sm" data-testid="public-dataset">
      <a className="inline-flex items-start gap-1 break-all font-medium underline" href={d.url} target="_blank" rel="noopener noreferrer">
        {d.id}<ExternalLink className="mt-0.5 size-3 shrink-0" aria-hidden /><span className="sr-only"> (opens the dataset page on Hugging Face)</span>
      </a>
      <div className="flex flex-wrap gap-1">
        {d.tasks.map((t) => <Badge key={t} variant="outline">{t}</Badge>)}
        {d.size && <Badge variant="outline">{d.size} rows</Badge>}
      </div>
      <p><span className="text-muted-foreground">Licence:</span> {d.licence}</p>
      <p>{d.chatFit ? "Chat training: looks suitable" : "Chat training: not marked as chat or instruction data"}</p>
      <p className="mt-auto flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        <span className="inline-flex items-center gap-1"><Download className="size-3" aria-hidden />{n(d.downloads)} downloads</span>
        <span className="inline-flex items-center gap-1"><Heart className="size-3" aria-hidden />{n(d.likes)} likes</span>
        <span>Updated {d.updated ?? "unknown"}</span>
      </p>
    </li>
  );
}

function CardGrid({ items, label }: { items: PublicDataset[]; label: string }) {
  if (items.length === 0) return <p className="text-sm text-muted-foreground">No datasets found. Try other words or another category.</p>;
  return <ul aria-label={label} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{items.map((d) => <DatasetCard key={d.id} d={d} />)}</ul>;
}

export function PublicDatasetsView({ projectName, q, uc, sort, browsing, results, suggestOn, canChange, traffic }: {
  projectName: string; q: string; uc: string; sort: Sort; browsing: boolean; results: Results; suggestOn: boolean; canChange: boolean; traffic: { suggestions: Suggestion[]; trafficError: boolean } | null;
}) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash | null>(null);
  const [pending, start] = useTransition();
  const toggle = (on: boolean) => start(async () => { const r = await setPublicDatasetSuggestions(on); setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error }); if (r.ok) router.refresh(); });
  const href = (nextUc: string) => `/own-models/public-datasets?${new URLSearchParams({ ...(q ? { q } : {}), ...(nextUc ? { uc: nextUc } : {}), ...(sort !== "downloads" ? { sort } : {}) }).toString()}`;
  const heading = browsing ? "Popular for chat and instructions" : `${results?.ok ? n(results.items.length) : "No"} dataset${results?.ok && results.items.length === 1 ? "" : "s"}${uc ? ` for ${USE_CASE_QUERIES[uc]?.label ?? uc}` : ""}${q ? ` matching “${q}”` : ""}`;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader title="Public datasets" description={`Project: ${projectName} · open datasets on Hugging Face that may help your own model`} actions={<Button variant="outline" asChild><Link href="/own-models/new">Ask for an own model</Link></Button>} />
      <FlashAlert flash={flash} />
      <p className="text-sm text-muted-foreground">We only show these. Nothing is downloaded and nothing is used for training. Read the licence before you use a dataset, and add its data to your own file or dataset yourself.</p>

      <form method="get" className="flex flex-wrap items-end gap-3" role="search" aria-label="Search public datasets">
        <div className="flex flex-col gap-1"><Label htmlFor="pd-q">Words to search for</Label><input id="pd-q" name="q" defaultValue={q} maxLength={60} className="h-9 w-64 max-w-full rounded-md border bg-transparent px-3 text-sm" /></div>
        <input type="hidden" name="uc" value={browsing ? "" : uc} />
        <div className="flex flex-col gap-1"><Label htmlFor="pd-sort">Sort by</Label>
          <select id="pd-sort" name="sort" defaultValue={sort} className="h-9 w-48 rounded-md border bg-background px-3 text-sm">
            {Object.entries(SORTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
        <Button type="submit">Search</Button>
        <p className="w-full text-sm text-muted-foreground">Searching sends only the words you type and the category you pick to Hugging Face.</p>
      </form>

      <nav aria-label="Categories" className="flex flex-wrap gap-2">
        <Link href={href("")} aria-current={browsing ? "page" : undefined} className={`rounded-full border px-3 py-1 text-sm ${browsing ? "border-foreground font-medium" : "text-muted-foreground hover:bg-secondary"}`}>Popular{browsing ? " (selected)" : ""}</Link>
        {Object.entries(USE_CASE_QUERIES).map(([k, v]) => {
          const on = !browsing && uc === k;
          return <Link key={k} href={href(k)} aria-current={on ? "page" : undefined} className={`rounded-full border px-3 py-1 text-sm ${on ? "border-foreground font-medium" : "text-muted-foreground hover:bg-secondary"}`}>{v.label}{on ? " (selected)" : ""}</Link>;
        })}
      </nav>

      <section aria-labelledby="pd-results" data-testid="search-results" className="flex flex-col gap-3">
        <h2 id="pd-results" className="text-lg font-medium">{heading}</h2>
        {results === null ? null : results.ok ? <CardGrid items={results.items} label="Datasets" /> : <p role="alert" className="text-sm">{results.error}</p>}
      </section>

      <Card data-testid="suggest-card">
        <CardHeader><CardTitle>Suggested for my traffic</CardTitle><CardDescription>Only for you if you turn it on. We look at which use cases your traffic has (words like “summarization”), never at what was said, and search for those words.</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <Switch id="suggest" checked={suggestOn} disabled={!canChange || pending} onCheckedChange={toggle} aria-label="Suggest public datasets from my traffic" className="mt-0.5" />
            <div className="flex flex-col gap-0.5">
              <Label htmlFor="suggest">Suggest public datasets from my traffic: {suggestOn ? "On" : "Off"}</Label>
              <p className="text-sm text-muted-foreground">{canChange ? "Owners and admins can change this. It is off until you turn it on." : "Only owners and admins can change this."}</p>
            </div>
          </div>
          {suggestOn && traffic && (
            traffic.trafficError ? <p role="alert" className="text-sm">Your traffic could not be read right now. Try again in a moment.</p>
            : traffic.suggestions.length === 0 ? <p className="text-sm text-muted-foreground">No use cases are labelled in the last 30 days yet. Turn on training data collection and let some traffic arrive, or browse above.</p>
            : traffic.suggestions.map((s) => (
              <section key={s.useCase} className="flex flex-col gap-2" data-testid="suggestion">
                <h3 className="text-sm font-medium">{s.label}: {s.percent}% of your traffic in the last 30 days</h3>
                {s.error ? <p role="alert" className="text-sm">{s.error}</p> : <CardGrid items={s.items} label={`Suggestions for ${s.label}`} />}
              </section>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
