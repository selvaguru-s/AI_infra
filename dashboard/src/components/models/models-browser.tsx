"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { LayoutGrid, Rows3, Search } from "lucide-react";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Input } from "@gateway/ui/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@gateway/ui/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { EmptyState } from "@/components/empty-state";
import { OffersTable } from "@/components/models/offers-table";
import { TableFrame } from "@gateway/ui/components/form";
import type { CatalogModel } from "@/lib/catalog";
import { OFFER_SORTS, PAGE_SIZE, availabilityBadges, callableKind, filterOffers, kindLabel, retirementText, unitText, offerStats, offersOf, paginate, sortOffers, type OfferSort } from "@/lib/models-list";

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

/** Text badges for a whole model: retirement, and whether anything can be called yet. */
function modelBadges(m: CatalogModel, now: Date): string[] {
  const out: string[] = [];
  const retire = retirementText(m.retiresAt, now);
  if (retire) out.push(retire);
  const first = m.routes.find((r) => r.callable) ?? m.routes[0];
  if (first) out.push(...availabilityBadges(m, first));
  return out;
}

/** Input and output cells of the by-model table: the cheapest per-token price, or the cheapest unit price. */
function ModelPriceCells({ m }: { m: CatalogModel }) {
  const r = m.routes.find((x) => x.callable) ?? m.routes[0];
  const unit = r ? unitText(r) : "";
  if (r && unit) {
    return (
      <>
        <TableCell className="text-right font-mono">{price(r.unitPrice)}<Unverified m={m} /><div className="font-sans text-xs text-muted-foreground">{unit}</div></TableCell>
        <TableCell className="text-right font-mono"><span aria-label="not priced separately">—</span></TableCell>
      </>
    );
  }
  return (
    <>
      <TableCell className="text-right font-mono">{price(m.fromInput)}<Unverified m={m} /></TableCell>
      <TableCell className="text-right font-mono">{price(m.fromOutput)}<Unverified m={m} /></TableCell>
    </>
  );
}

const gridRoute = (m: CatalogModel) => m.routes.find((r) => r.callable) ?? m.routes[0];
const gridUnit = (m: CatalogModel) => { const r = gridRoute(m); return r ? unitText(r) : ""; };
const gridUnitPrice = (m: CatalogModel) => gridRoute(m)?.unitPrice ?? null;

export function ModelsBrowser({ models, signedIn }: { models: CatalogModel[]; signedIn: boolean }) {
  const [q, setQ] = useState("");
  const [want, setWant] = useState<string[]>([]);
  const [vendor, setVendor] = useState("all");
  const [stage, setStage] = useState<"all" | "ga" | "preview">("all");
  const [sort, setSort] = useState<Sort>("name");
  const [view, setView] = useState<"table" | "grid">("table");
  const [mode, setMode] = useState<"offers" | "models">("offers"); // one row per provider offer (default) or one row per model
  const [provider, setProvider] = useState("all");
  const [kind, setKind] = useState("all");
  const [now] = useState(() => new Date());
  const [offerSort, setOfferSort] = useState<OfferSort>("model");
  const [page, setPage] = useState(1);

  const vendors = useMemo(() => [...new Set(models.map((m) => m.vendor ?? "Other"))].sort(), [models]);
  const offers = useMemo(() => offersOf(models), [models]);
  const providerList = useMemo(() => {
    const seen = new Map<string, string>();
    for (const o of offers) seen.set(o.route.provider, o.route.providerName);
    return [...seen].sort((a, b) => a[1].localeCompare(b[1]));
  }, [offers]);
  const kinds = useMemo(() => [...new Set(models.map((m) => m.kind))].sort((a, b) => Number(callableKind(b)) - Number(callableKind(a)) || kindLabel(a).localeCompare(kindLabel(b))), [models]);
  const filter = useMemo(() => ({ q, vendor, stage, caps: want, provider, kind }), [q, vendor, stage, want, provider, kind]);
  const shownOffers = useMemo(() => sortOffers(filterOffers(offers, filter), offerSort), [offers, filter, offerSort]);
  const paged = paginate(shownOffers, page, PAGE_SIZE);
  useEffect(() => setPage(1), [q, vendor, stage, want, provider, kind, offerSort, mode]); // a new filter or sort starts at page 1
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = models.filter((m) =>
      (!needle || [m.id, m.name, m.vendor ?? "", m.family ?? ""].some((s) => s.toLowerCase().includes(needle))) &&
      want.every((c) => m.capabilities[c]) &&
      (vendor === "all" || (m.vendor ?? "Other") === vendor) &&
      (stage === "all" || m.lifecycle === stage) &&
      (kind === "all" || m.kind === kind) &&
      (provider === "all" || m.routes.some((r) => r.provider === provider)));
    const by: Record<Sort, (a: CatalogModel, b: CatalogModel) => number> = {
      name: (a, b) => a.name.localeCompare(b.name),
      input: (a, b) => a.fromInput - b.fromInput,
      output: (a, b) => a.fromOutput - b.fromOutput,
      context: (a, b) => b.context - a.context,
      newest: (a, b) => (b.released ?? "").localeCompare(a.released ?? ""),
    };
    return [...list].sort(by[sort]);
  }, [models, q, want, vendor, stage, sort, provider, kind]);

  const stats = offerStats(models, offers);

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Models</h1>
        <p className="max-w-2xl text-muted-foreground">
          Every model you can call through one API key, and every provider that offers it with that provider&apos;s own price. Use the plain model name to let the gateway try providers in its own order,
          or write <span className="font-mono">provider/model</span> to choose one.
        </p>
      </div>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-5" aria-label="Catalog totals">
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
          <Select value={kind} onValueChange={setKind}>
            <SelectTrigger aria-label="Type" className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All types</SelectItem>
              {kinds.map((k) => (<SelectItem key={k} value={k}>{kindLabel(k)}{callableKind(k) ? "" : " (not available yet)"}</SelectItem>))}
            </SelectContent>
          </Select>
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger aria-label="Provider" className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All providers</SelectItem>
              {providerList.map(([id, name]) => (<SelectItem key={id} value={id}>{name}</SelectItem>))}
            </SelectContent>
          </Select>
          {mode === "offers" ? (
            <Select value={offerSort} onValueChange={(v) => setOfferSort(v as OfferSort)}>
              <SelectTrigger aria-label="Sort by" className="w-40"><SelectValue /></SelectTrigger>
              <SelectContent>{OFFER_SORTS.map(([v, l]) => (<SelectItem key={v} value={v}>{l}</SelectItem>))}</SelectContent>
            </Select>
          ) : (
            <Select value={sort} onValueChange={(v) => setSort(v as Sort)}>
              <SelectTrigger aria-label="Sort by" className="w-40"><SelectValue /></SelectTrigger>
              <SelectContent>{SORTS.map(([v, l]) => (<SelectItem key={v} value={v}>{l}</SelectItem>))}</SelectContent>
            </Select>
          )}
          <ToggleGroup type="single" value={mode} onValueChange={(v) => v && setMode(v as "offers" | "models")} variant="outline" aria-label="List by">
            <ToggleGroupItem value="offers" className="px-3">By provider offer</ToggleGroupItem>
            <ToggleGroupItem value="models" className="px-3">By model</ToggleGroupItem>
          </ToggleGroup>
          {mode === "models" && (
            <ToggleGroup type="single" value={view} onValueChange={(v) => v && setView(v as "table" | "grid")} variant="outline" aria-label="View">
              <ToggleGroupItem value="table" aria-label="Table view"><Rows3 className="size-4" /></ToggleGroupItem>
              <ToggleGroupItem value="grid" aria-label="Grid view"><LayoutGrid className="size-4" /></ToggleGroupItem>
            </ToggleGroup>
          )}
        </div>
        <ToggleGroup type="multiple" value={want} onValueChange={setWant} variant="outline" size="sm" className="flex-wrap justify-start" aria-label="Capabilities">
          {Object.entries(CAP).map(([k, l]) => (<ToggleGroupItem key={k} value={k} className="px-3">{l}</ToggleGroupItem>))}
        </ToggleGroup>
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {mode === "offers" ? `${shownOffers.length} ${shownOffers.length === 1 ? "offer" : "offers"}` : `${shown.length} ${shown.length === 1 ? "model" : "models"}`} · prices per 1M tokens unless a price says otherwise{signedIn ? ", for your organization" : ""} · <span aria-hidden>*</span> price not verified yet
        </p>
      </div>

      {(mode === "offers" ? shownOffers.length : shown.length) === 0 ? (
        <EmptyState icon={Search} title="No models match" hint="Clear a filter or try another search." />
      ) : mode === "offers" ? (
        <OffersTable now={now} offers={paged.items} page={paged.page} pages={paged.pages} total={paged.total} onPage={setPage} />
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
                  <ModelPriceCells m={m} />
                  <TableCell className="text-right font-mono">{price(m.fromCached)}</TableCell>
                  <TableCell className="text-right font-mono">{m.routes.filter((r) => r.callable).length}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {caps(m).slice(0, 3).map((c) => (<Badge key={c} variant="secondary">{CAP[c]}</Badge>))}
                      {caps(m).length > 3 && <Badge variant="outline">+{caps(m).length - 3}</Badge>}
                      {m.lifecycle === "preview" && <Badge variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">Preview</Badge>}
                      {m.kind !== "chat" && <Badge variant="outline">{kindLabel(m.kind)}</Badge>}
                      {modelBadges(m, now).map((t) => (<Badge key={t} variant="outline">{t}</Badge>))}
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
                  <div className="flex items-center gap-2 font-medium">{m.name}{m.lifecycle === "preview" && <Badge variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">Preview</Badge>}{modelBadges(m, now).map((t) => (<Badge key={t} variant="outline">{t}</Badge>))}</div>
                  <div className="font-mono text-xs text-muted-foreground">{m.id}</div>
                </div>
                {m.description && <p className="line-clamp-2 text-sm text-muted-foreground">{m.description}</p>}
                <div className="mt-auto flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground">
                  <span>{tokens(m.context)} context</span>
                  {gridUnit(m) ? <span>{price(gridUnitPrice(m))}<Unverified m={m} /> {gridUnit(m)}</span> : (<>
                    <span>{price(m.fromInput)}<Unverified m={m} /> in</span>
                    <span>{price(m.fromOutput)}<Unverified m={m} /> out</span>
                  </>)}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
