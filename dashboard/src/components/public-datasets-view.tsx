"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ExternalLink } from "lucide-react";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";
import { setPublicDatasetSuggestions } from "@/app/(app)/public-datasets-actions";
import { USE_CASE_QUERIES, type PublicDataset } from "@/lib/public-datasets";
import type { Suggestion } from "@/lib/public-datasets-store";

type Results = { ok: true; items: PublicDataset[] } | { ok: false; error: string } | null;

function DatasetTable({ items, label }: { items: PublicDataset[]; label: string }) {
  if (items.length === 0) return <p className="text-sm text-muted-foreground">No datasets found.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm" aria-label={label}>
        <thead><tr className="border-b text-muted-foreground"><th className="py-2 pr-4 font-medium">Dataset</th><th className="py-2 pr-4 font-medium">Licence</th><th className="py-2 pr-4 font-medium">Chat training</th><th className="py-2 pr-4 font-medium">Downloads</th><th className="py-2 font-medium">Updated</th></tr></thead>
        <tbody>
          {items.map((d) => (
            <tr key={d.id} className="border-b align-top" data-testid="public-dataset">
              <td className="py-2 pr-4">
                <a className="inline-flex items-center gap-1 font-medium underline" href={d.url} target="_blank" rel="noopener noreferrer">{d.id}<ExternalLink className="size-3" aria-hidden /><span className="sr-only"> (opens the dataset page on Hugging Face)</span></a>
                <div className="text-muted-foreground">{[...d.tasks, d.size ? `${d.size} rows` : null].filter(Boolean).join(" · ")}</div>
              </td>
              <td className="py-2 pr-4">{d.licence}</td>
              <td className="py-2 pr-4">{d.chatFit ? "Looks suitable" : "Not marked as chat or instruction data"}</td>
              <td className="py-2 pr-4">{d.downloads.toLocaleString("en-US")}</td>
              <td className="py-2">{d.updated ?? "unknown"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PublicDatasetsView({ projectName, q, uc, results, suggestOn, canChange, traffic }: {
  projectName: string; q: string; uc: string; results: Results; suggestOn: boolean; canChange: boolean; traffic: { suggestions: Suggestion[]; trafficError: boolean } | null;
}) {
  const router = useRouter();
  const [flash, setFlash] = useState<Flash | null>(null);
  const [pending, start] = useTransition();
  const toggle = (on: boolean) => start(async () => { const r = await setPublicDatasetSuggestions(on); setFlash(r.ok ? { kind: "success", text: r.message ?? "Saved." } : { kind: "danger", text: r.error }); if (r.ok) router.refresh(); });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title="Public datasets" description={`Project: ${projectName} · open datasets on Hugging Face that may help your own model`} actions={<Button variant="outline" asChild><Link href="/own-models/new">Ask for an own model</Link></Button>} />
      <FlashAlert flash={flash} />
      <p className="text-sm text-muted-foreground">We only show these. Nothing is downloaded and nothing is used for training. Read the licence before you use a dataset, and add its data to your own file or dataset yourself.</p>

      <Card>
        <CardHeader><CardTitle>Search</CardTitle><CardDescription>Searching sends only the words you type here, or the use case you pick, to Hugging Face.</CardDescription></CardHeader>
        <CardContent>
          <form method="get" className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1"><Label htmlFor="pd-q">Words to search for</Label><input id="pd-q" name="q" defaultValue={q} maxLength={60} className="h-9 w-64 rounded-md border bg-transparent px-3 text-sm" /></div>
            <div className="flex flex-col gap-1"><Label htmlFor="pd-uc">Use case</Label>
              <select id="pd-uc" name="uc" defaultValue={uc} className="h-9 w-56 rounded-md border bg-background px-3 text-sm">
                <option value="">Any</option>
                {Object.entries(USE_CASE_QUERIES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </div>
            <Button type="submit">Search</Button>
          </form>
          {results && (
            <div className="mt-4" data-testid="search-results">
              {results.ok ? <DatasetTable items={results.items} label="Search results" /> : <p role="alert" className="text-sm">{results.error}</p>}
            </div>
          )}
        </CardContent>
      </Card>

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
            : traffic.suggestions.length === 0 ? <p className="text-sm text-muted-foreground">No use cases are labelled in the last 30 days yet. Turn on training data collection and let some traffic arrive, or use the search above.</p>
            : traffic.suggestions.map((s) => (
              <section key={s.useCase} className="flex flex-col gap-2" data-testid="suggestion">
                <h3 className="text-sm font-medium">{s.label}: {s.percent}% of your traffic in the last 30 days</h3>
                {s.error ? <p role="alert" className="text-sm">{s.error}</p> : <DatasetTable items={s.items} label={`Suggestions for ${s.label}`} />}
              </section>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
