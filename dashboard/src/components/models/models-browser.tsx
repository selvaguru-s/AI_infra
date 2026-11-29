"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ArrowDownToLine, ArrowUpDown, ArrowUpFromLine, Boxes, Building2, ChevronDown, CircleCheck, Layers, LayoutGrid, ListFilter, Rows3, Search, Server, Shapes, SlidersHorizontal, Sparkles, Tag, Zap, X, type LucideIcon } from "lucide-react";
import { CapIcon } from "@/components/models/cap-icons";
import { Th } from "@/components/models/th";
import { ProviderBadge } from "@/components/provider-badge";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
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

/** An icon for a catalog total, chosen from the words of its label. */
function statIcon(label: string): LucideIcon {
  const l = label.toLowerCase();
  return l.includes("provider") ? Server : l.includes("vendor") ? Building2 : l.includes("offer") ? Tag : l.includes("model") ? Boxes : ListFilter;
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
  const activeFilters = (q.trim() ? 1 : 0) + (vendor !== "all" ? 1 : 0) + (stage !== "all" ? 1 : 0) + (kind !== "all" ? 1 : 0) + (provider !== "all" ? 1 : 0) + want.length;
  const clearFilters = () => { setQ(""); setVendor("all"); setStage("all"); setKind("all"); setProvider("all"); setWant([]); };
  const [filtersOpen, setFiltersOpen] = useState(false); // below 1024 px the filters sit behind a button; from 1024 px they are always in the side panel

  const field = (label: string, control: React.ReactNode, Icon?: LucideIcon) => (
    <div className="flex flex-col gap-1.5"><div aria-hidden className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">{Icon && <Icon className="size-3.5" />}{label}</div>{control}</div>
  );

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2 pt-2 pb-2">
        <h1 className="pilot-rise flex items-center gap-3 text-3xl font-semibold tracking-tight sm:text-4xl lg:text-5xl"><Boxes aria-hidden className="size-7 text-[color:var(--brand,currentColor)] sm:size-9 lg:size-11" />Models</h1>
        <p className="pilot-rise max-w-2xl text-muted-foreground lg:text-lg" style={{ "--i": 1 } as React.CSSProperties}>
          Every model you can call through one API key, and every provider that offers it with that provider&apos;s own price. Use the plain model name to let the gateway try providers in its own order,
          or write <span className="font-mono">provider/model</span> to choose one.
        </p>
      </div>

      <dl className="grid grid-cols-2 gap-3 max-sm:[&>div:last-child:nth-child(odd)]:col-span-2 sm:grid-cols-3 lg:grid-cols-5" aria-label="Catalog totals">
        {stats.map(([label, n], i) => (
          <div key={label} className="pilot-card pilot-lift pilot-rise rounded-xl p-4" style={{ "--i": i + 2 } as React.CSSProperties}>
            <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">{(() => { const I = statIcon(label); return <I aria-hidden className="size-3.5" />; })()}{label}</dt>
            <dd className="mt-1 font-mono text-3xl font-semibold tabular-nums">{n}</dd>
          </div>
        ))}
      </dl>

      <div className="grid gap-6 lg:grid-cols-[17rem_minmax(0,1fr)] lg:items-start lg:gap-8">
        <aside aria-label="Filters" className="flex flex-col gap-3 lg:sticky lg:top-20 lg:-mx-2 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto lg:px-2 lg:py-2">
          <Button variant="outline" className="w-full justify-between lg:hidden" aria-expanded={filtersOpen} aria-controls="filters-panel" onClick={() => setFiltersOpen(!filtersOpen)}>
            <span className="flex items-center gap-2"><SlidersHorizontal aria-hidden className="size-4" />Filters{activeFilters > 0 && <Badge>{activeFilters}<span className="sr-only"> active</span></Badge>}</span>
            <ChevronDown aria-hidden className={`size-4 transition-transform duration-200 ${filtersOpen ? "rotate-180" : ""}`} />
          </Button>
          <div id="filters-panel" className={`${filtersOpen ? "flex" : "hidden"} pilot-card flex-col gap-4 rounded-xl p-4 lg:flex`}>
            {field("Search", (
              <div className="relative">
                <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input aria-label="Search models" placeholder="Name, ID or vendor" value={q} onChange={(e) => setQ(e.target.value)} className="pl-9" />
              </div>
            ), Search)}
            {field("Vendor", (
              <Select value={vendor} onValueChange={setVendor}>
                <SelectTrigger aria-label="Vendor" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All vendors</SelectItem>
                  {vendors.map((v) => (<SelectItem key={v} value={v}>{v}</SelectItem>))}
                </SelectContent>
              </Select>
            ), Building2)}
            {field("Availability", (
              <Select value={stage} onValueChange={(v) => setStage(v as "all" | "ga" | "preview")}>
                <SelectTrigger aria-label="Availability" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">GA and Preview</SelectItem>
                  <SelectItem value="ga">Generally available</SelectItem>
                  <SelectItem value="preview">Preview</SelectItem>
                </SelectContent>
              </Select>
            ), CircleCheck)}
            {field("Type", (
              <Select value={kind} onValueChange={setKind}>
                <SelectTrigger aria-label="Type" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All types</SelectItem>
                  {kinds.map((k) => (<SelectItem key={k} value={k}>{kindLabel(k)}{callableKind(k) ? "" : " (not available yet)"}</SelectItem>))}
                </SelectContent>
              </Select>
            ), Shapes)}
            {field("Provider", (
              <Select value={provider} onValueChange={setProvider}>
                <SelectTrigger aria-label="Provider" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All providers</SelectItem>
                  {providerList.map(([id, name]) => (<SelectItem key={id} value={id}>{name}</SelectItem>))}
                </SelectContent>
              </Select>
            ), Server)}
            {field("Capabilities", (
              <ToggleGroup type="multiple" value={want} onValueChange={setWant} variant="outline" size="sm" className="flex-wrap justify-start gap-1.5 shadow-none" spacing={1} aria-label="Capabilities">
                {Object.entries(CAP).map(([k, l]) => (<ToggleGroupItem key={k} value={k} className="gap-1.5 px-3 [&_svg]:size-3.5"><CapIcon cap={k} />{l}</ToggleGroupItem>))}
              </ToggleGroup>
            ), Sparkles)}
            {activeFilters > 0 && (
              <Button variant="ghost" size="sm" className="self-start" onClick={clearFilters}><X aria-hidden className="size-4" />Clear {activeFilters === 1 ? "filter" : `${activeFilters} filters`}</Button>
            )}
          </div>
        </aside>

        <section aria-label="Results" className="flex min-w-0 flex-col gap-4">
          <div className="sticky top-14 z-20 -mx-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-background/85 px-2 py-2 backdrop-blur">
            <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground" aria-live="polite">
              {mode === "offers" ? `${shownOffers.length} ${shownOffers.length === 1 ? "offer" : "offers"}` : `${shown.length} ${shown.length === 1 ? "model" : "models"}`} · prices per 1M tokens unless a price says otherwise{signedIn ? ", for your organization" : ""} · <span aria-hidden>*</span> price not verified yet
            </p>
            <div className="flex flex-wrap items-center gap-2 max-sm:w-full lg:shrink-0">
              <span aria-hidden className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground max-sm:hidden"><ArrowUpDown className="size-3.5" />Sort by</span>
              {mode === "offers" ? (
                <Select value={offerSort} onValueChange={(v) => setOfferSort(v as OfferSort)}>
                  <SelectTrigger aria-label="Sort by" className="w-40 max-sm:w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{OFFER_SORTS.map(([v, l]) => (<SelectItem key={v} value={v}>{l}</SelectItem>))}</SelectContent>
                </Select>
              ) : (
                <Select value={sort} onValueChange={(v) => setSort(v as Sort)}>
                  <SelectTrigger aria-label="Sort by" className="w-40 max-sm:w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{SORTS.map(([v, l]) => (<SelectItem key={v} value={v}>{l}</SelectItem>))}</SelectContent>
                </Select>
              )}
              <ToggleGroup type="single" value={mode} onValueChange={(v) => v && setMode(v as "offers" | "models")} variant="outline" aria-label="List by" className="max-sm:w-full">
                <ToggleGroupItem value="offers" className="px-3 max-sm:flex-1">By provider offer</ToggleGroupItem>
                <ToggleGroupItem value="models" className="px-3 max-sm:flex-1">By model</ToggleGroupItem>
              </ToggleGroup>
              {mode === "models" && (
                <ToggleGroup type="single" value={view} onValueChange={(v) => v && setView(v as "table" | "grid")} variant="outline" aria-label="View">
                  <ToggleGroupItem value="table" aria-label="Table view"><Rows3 className="size-4" /></ToggleGroupItem>
                  <ToggleGroupItem value="grid" aria-label="Grid view"><LayoutGrid className="size-4" /></ToggleGroupItem>
                </ToggleGroup>
              )}
            </div>
          </div>

          {(mode === "offers" ? shownOffers.length : shown.length) === 0 ? (
            <EmptyState icon={Search} title="No models match" hint="Clear a filter or try another search." />
          ) : mode === "offers" ? (
            <OffersTable now={now} offers={paged.items} page={paged.page} pages={paged.pages} total={paged.total} onPage={setPage} />
          ) : view === "table" ? (
            <TableFrame className="pilot-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead><Th icon={Boxes}>Model</Th></TableHead>
                    <TableHead className="text-right"><Th icon={Layers} end>Context</Th></TableHead>
                    <TableHead className="text-right"><Th icon={ArrowDownToLine} end>Input</Th></TableHead>
                    <TableHead className="text-right"><Th icon={ArrowUpFromLine} end>Output</Th></TableHead>
                    <TableHead className="hidden text-right min-[1700px]:table-cell"><Th icon={Zap} end>Cache read</Th></TableHead>
                    <TableHead className="text-right"><Th icon={Server} end>Providers</Th></TableHead>
                    <TableHead><Th icon={Sparkles}>Capabilities</Th></TableHead>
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
                      <TableCell className="hidden text-right font-mono min-[1700px]:table-cell">{price(m.fromCached)}</TableCell>
                      <TableCell className="text-right font-mono">{m.routes.filter((r) => r.callable).length}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {caps(m).slice(0, 3).map((c) => (<Badge key={c} variant="secondary"><CapIcon cap={c} />{CAP[c]}</Badge>))}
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
            <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {shown.map((m, i) => (
                <li key={m.id} className="pilot-rise" style={{ "--i": i } as React.CSSProperties}>
                  <Link href={modelHref(m.id)} className="pilot-card pilot-lift flex h-full flex-col gap-3 rounded-xl p-5">
                    <div className="flex items-start gap-3">
                      <ProviderBadge badge={(m.vendor ?? m.name).slice(0, 2).toUpperCase()} name={m.vendor} className="mt-0.5" />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5 font-medium">{m.name}{m.lifecycle === "preview" && <Badge variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">Preview</Badge>}{modelBadges(m, now).map((t) => (<Badge key={t} variant="outline">{t}</Badge>))}</div>
                        <div className="truncate font-mono text-xs text-muted-foreground">{m.id}</div>
                      </div>
                    </div>
                    {m.description && <p className="line-clamp-2 text-sm text-muted-foreground">{m.description}</p>}
                    <div className="mt-auto flex flex-wrap gap-x-4 gap-y-1 border-t pt-3 font-mono text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1"><Layers aria-hidden className="size-3.5" />{tokens(m.context)} context</span>
                      {gridUnit(m) ? <span className="inline-flex items-center gap-1"><Tag aria-hidden className="size-3.5" />{price(gridUnitPrice(m))}<Unverified m={m} /> {gridUnit(m)}</span> : (<>
                        <span className="inline-flex items-center gap-1"><ArrowDownToLine aria-hidden className="size-3.5" />{price(m.fromInput)}<Unverified m={m} /> in</span>
                        <span className="inline-flex items-center gap-1"><ArrowUpFromLine aria-hidden className="size-3.5" />{price(m.fromOutput)}<Unverified m={m} /> out</span>
                      </>)}
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
