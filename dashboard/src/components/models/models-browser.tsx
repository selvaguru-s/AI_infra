"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { LayoutGrid, Rows3, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { EmptyState } from "@/components/empty-state";
import { TableFrame } from "@/components/form";
import type { CatalogModel } from "@/lib/catalog";

// (kept in sync with lib/catalog.ts; duplicated because that module is server-only)
const CAP: Record<string, string> = { streaming: "Streaming", tools: "Tools", vision: "Vision", json: "JSON", reasoning: "Reasoning", embeddings: "Embeddings" };
const SORTS = [["name", "Name"], ["input", "Input price"], ["output", "Output price"], ["context", "Context size"], ["newest", "Newest"]] as const;
type Sort = (typeof SORTS)[number][0];

const price = (usd: number | null) => (usd === null || !Number.isFinite(usd) ? "—" : usd === 0 ? "Free" : `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`);
const tokens = (n: number | null) => (n === null ? "—" : n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
export const modelHref = (id: string) => `/models/${id.split("/").map(encodeURIComponent).join("/")}`;
const caps = (m: CatalogModel) => Object.keys(CAP).filter((k) => m.capabilities[k]);

/** A small asterisk after a price that has not been checked against the provider's official price list. */
function Unverified({ m }: { m: CatalogModel }) {
  if (m.pricesVerified) return null;
  return <span title="Price not verified yet" className="text-[color:var(--warning-text)]">*<span className="sr-only"> (price not verified)</span></span>;
}

export function ModelsBrowser({ models, signedIn }: { models: CatalogModel[]; signedIn: boolean }) {
  const [q, setQ] = useState("");
  const [want, setWant] = useState<string[]>([]);
  const [vendor, setVendor] = useState("all");
  const [stage, setStage] = useState<"all" | "ga" | "preview">("all");
  const [sort, setSort] = useState<Sort>("name");
  const [view, setView] = useState<"table" | "grid">("table");

  const vendors = useMemo(() => [...new Set(models.map((m) => m.vendor ?? "Other"))].sort(), [models]);
  const providers = useMemo(() => new Set(models.flatMap((m) => m.routes.map((r) => r.provider))), [models]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = models.filter((m) =>
      (!needle || [m.id, m.name, m.vendor ?? "", m.family ?? ""].some((s) => s.toLowerCase().includes(needle))) &&
      want.every((c) => m.capabilities[c]) &&
      (vendor === "all" || (m.vendor ?? "Other") === vendor) &&
      (stage === "all" || m.lifecycle === stage));
    const by: Record<Sort, (a: CatalogModel, b: CatalogModel) => number> = {
      name: (a, b) => a.name.localeCompare(b.name),
      input: (a, b) => a.fromInput - b.fromInput,
      output: (a, b) => a.fromOutput - b.fromOutput,
      context: (a, b) => b.context - a.context,
      newest: (a, b) => (b.released ?? "").localeCompare(a.released ?? ""),
    };
    return [...list].sort(by[sort]);
  }, [models, q, want, vendor, stage, sort]);

  const stats: [string, number][] = [
    ["Models", models.length],
    ["Providers", providers.size],
    ["Vision", models.filter((m) => m.capabilities.vision).length],
    ["Tool calling", models.filter((m) => m.capabilities.tools).length],
    ["Reasoning", models.filter((m) => m.capabilities.reasoning).length],
  ];

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Models</h1>
        <p className="max-w-2xl text-muted-foreground">
          Every model you can call through one API key. Filter by capability, compare prices and context sizes, then use the model ID in any OpenAI or Anthropic SDK.
        </p>
      </div>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-5">
        {stats.map(([label, n]) => (
          <div key={label} className="bg-background p-4">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 font-mono text-2xl font-semibold">{n}</dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-56 flex-1">
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Search models" placeholder="Search by name, ID or vendor" value={q} onChange={(e) => setQ(e.target.value)} className="pl-9" />
          </div>
          <Select value={vendor} onValueChange={setVendor}>
            <SelectTrigger aria-label="Vendor" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All vendors</SelectItem>
              {vendors.map((v) => (<SelectItem key={v} value={v}>{v}</SelectItem>))}
            </SelectContent>
          </Select>
          <Select value={stage} onValueChange={(v) => setStage(v as "all" | "ga" | "preview")}>
            <SelectTrigger aria-label="Availability" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">GA and Preview</SelectItem>
              <SelectItem value="ga">Generally available</SelectItem>
              <SelectItem value="preview">Preview</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(v) => setSort(v as Sort)}>
            <SelectTrigger aria-label="Sort by" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>{SORTS.map(([v, l]) => (<SelectItem key={v} value={v}>{l}</SelectItem>))}</SelectContent>
          </Select>
          <ToggleGroup type="single" value={view} onValueChange={(v) => v && setView(v as "table" | "grid")} variant="outline" aria-label="View">
            <ToggleGroupItem value="table" aria-label="Table view"><Rows3 className="size-4" /></ToggleGroupItem>
            <ToggleGroupItem value="grid" aria-label="Grid view"><LayoutGrid className="size-4" /></ToggleGroupItem>
          </ToggleGroup>
        </div>
        <ToggleGroup type="multiple" value={want} onValueChange={setWant} variant="outline" size="sm" className="flex-wrap justify-start" aria-label="Capabilities">
          {Object.entries(CAP).map(([k, l]) => (<ToggleGroupItem key={k} value={k} className="px-3">{l}</ToggleGroupItem>))}
        </ToggleGroup>
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {shown.length} {shown.length === 1 ? "model" : "models"} · prices per 1M tokens{signedIn ? ", for your organization" : ""} · <span aria-hidden>*</span> price not verified yet
        </p>
      </div>

      {shown.length === 0 ? (
        <EmptyState icon={Search} title="No models match" hint="Clear a filter or try another search." />
      ) : view === "table" ? (
        <TableFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead className="text-right">Context</TableHead>
                <TableHead className="text-right">Input</TableHead>
                <TableHead className="text-right">Output</TableHead>
                <TableHead className="text-right">Cache read</TableHead>
                <TableHead className="text-right">Providers</TableHead>
                <TableHead>Capabilities</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((m) => (
                <TableRow key={m.id}>
                  <TableCell>
                    <Link href={modelHref(m.id)} className="font-medium hover:underline">{m.name}</Link>
                    <div className="font-mono text-xs text-muted-foreground">{m.id}{m.vendor ? ` · ${m.vendor}` : ""}</div>
                  </TableCell>
                  <TableCell className="text-right font-mono">{tokens(m.context)}</TableCell>
                  <TableCell className="text-right font-mono">{price(m.fromInput)}<Unverified m={m} /></TableCell>
                  <TableCell className="text-right font-mono">{price(m.fromOutput)}<Unverified m={m} /></TableCell>
                  <TableCell className="text-right font-mono">{price(m.fromCached)}</TableCell>
                  <TableCell className="text-right font-mono">{m.routes.length}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {caps(m).slice(0, 3).map((c) => (<Badge key={c} variant="secondary">{CAP[c]}</Badge>))}
                      {caps(m).length > 3 && <Badge variant="outline">+{caps(m).length - 3}</Badge>}
                      {m.lifecycle === "preview" && <Badge variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">Preview</Badge>}
                      {m.status === "deprecated" && <Badge variant="outline">Deprecated</Badge>}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((m) => (
            <li key={m.id}>
              <Link href={modelHref(m.id)} className="flex h-full flex-col gap-3 rounded-xl border p-5 transition-colors hover:bg-secondary/60">
                <div>
                  <div className="flex items-center gap-2 font-medium">{m.name}{m.lifecycle === "preview" && <Badge variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">Preview</Badge>}</div>
                  <div className="font-mono text-xs text-muted-foreground">{m.id}</div>
                </div>
                {m.description && <p className="line-clamp-2 text-sm text-muted-foreground">{m.description}</p>}
                <div className="mt-auto flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground">
                  <span>{tokens(m.context)} context</span>
                  <span>{price(m.fromInput)}<Unverified m={m} /> in</span>
                  <span>{price(m.fromOutput)}<Unverified m={m} /> out</span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
