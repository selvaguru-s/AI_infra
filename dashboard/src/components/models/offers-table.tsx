"use client";

import Link from "next/link";
import { ArrowDownToLine, ArrowUpFromLine, Boxes, ChevronLeft, ChevronRight, Layers, Server, Sparkles, Zap } from "lucide-react";
import { CapIcon } from "@/components/models/cap-icons";
import { Th } from "@/components/models/th";
import { ProviderBadge } from "@/components/provider-badge";
import { CopyName } from "@/components/models/copy-name";
import { TableFrame } from "@gateway/ui/components/form";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { availabilityBadges, kindLabel, pageNumbers, pinName, retirementText, unitText, type Offer } from "@/lib/models-list";

// (kept in sync with lib/catalog.ts; duplicated because that module is server-only)
const CAP: Record<string, string> = { streaming: "Streaming", tools: "Tools", vision: "Vision", json: "JSON", reasoning: "Reasoning", embeddings: "Embeddings" };
const price = (usd: number | null) => (usd === null || !Number.isFinite(usd) ? "—" : usd === 0 ? "Free" : `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`);
const tokens = (n: number | null) => (n === null ? "—" : n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const href = (id: string) => `/models/${id.split("/").map(encodeURIComponent).join("/")}`;

/** A small asterisk after a price that has not been checked against the provider's official price list. */
function Unverified({ ok }: { ok: boolean }) {
  if (ok) return null;
  return <span title="Price not verified yet" className="text-[color:var(--warning-text)]">*<span className="sr-only"> (price not verified)</span></span>;
}

/** The input and output price cells of a route: per 1M tokens, or one price per image, second, 1K characters or hour. */
function PriceCells({ r }: { r: Offer["route"] }) {
  const unit = unitText(r);
  if (unit) {
    return (
      <>
        <TableCell className="text-right font-mono">{price(r.unitPrice)}<Unverified ok={r.priceVerified} /><div className="font-sans text-xs text-muted-foreground">{unit}</div></TableCell>
        <TableCell className="text-right font-mono"><span aria-label="not priced separately">—</span></TableCell>
      </>
    );
  }
  return (
    <>
      <TableCell className="text-right font-mono">{price(r.input)}<Unverified ok={r.priceVerified} /></TableCell>
      <TableCell className="text-right font-mono">{price(r.output)}<Unverified ok={r.priceVerified} /></TableCell>
    </>
  );
}

export function OffersTable({ now, offers, page, pages, total, onPage }: { now: Date; offers: Offer[]; page: number; pages: number; total: number; onPage: (p: number) => void }) {
  return (
    <div className="flex flex-col gap-3">
      <TableFrame className="pilot-card">
        <Table aria-label="Models by provider offer">
          <TableHeader>
            <TableRow>
              <TableHead><Th icon={Server}>Provider</Th></TableHead>
              <TableHead><Th icon={Boxes}>Model</Th></TableHead>
              <TableHead className="text-right"><Th icon={ArrowDownToLine} end>Input</Th></TableHead>
              <TableHead className="text-right"><Th icon={ArrowUpFromLine} end>Output</Th></TableHead>
              <TableHead className="hidden text-right min-[1700px]:table-cell"><Th icon={Zap} end>Cache read</Th></TableHead>
              <TableHead className="text-right"><Th icon={Layers} end>Context</Th></TableHead>
              <TableHead><Th icon={Sparkles}>Capabilities</Th></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {offers.map(({ key, model: m, route: r, order }) => {
              const caps = Object.keys(CAP).filter((k) => m.capabilities[k]);
              const retire = retirementText(m.retiresAt, now);
              return (
                <TableRow key={key} data-offer={`${r.provider}/${m.id}`}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <ProviderBadge badge={r.providerBadge} name={r.providerName} />
                      <div>
                        <div className="font-medium">{r.providerName}</div>
                        <div className="text-xs text-muted-foreground">{order} · {r.region}</div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link href={href(m.id)} className="font-medium hover:underline">{m.name}</Link>
                      {m.lifecycle === "preview" && <Badge variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">Preview</Badge>}
                      {retire && <Badge variant="outline">{retire}</Badge>}
                      {availabilityBadges(m, r).map((t) => (<Badge key={t} variant="outline" className="border-[color:var(--warning)] text-[color:var(--warning-text)]">{t}</Badge>))}
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-xs text-muted-foreground">{pinName({ model: m, route: r })}</span>
                      <CopyName text={pinName({ model: m, route: r })} label={`Copy ${pinName({ model: m, route: r })}, the model name that uses ${r.providerName}`} />
                    </div>
                  </TableCell>
                  <PriceCells r={r} />
                  <TableCell className="hidden text-right font-mono min-[1700px]:table-cell">{price(r.cached)}</TableCell>
                  <TableCell className="text-right font-mono">{tokens(m.context)}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {m.kind !== "chat" && <Badge variant="outline">{kindLabel(m.kind)}</Badge>}
                      {caps.slice(0, 3).map((c) => (<Badge key={c} variant="secondary"><CapIcon cap={c} />{CAP[c]}</Badge>))}
                      {caps.length > 3 && <Badge variant="outline">+{caps.length - 3}</Badge>}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableFrame>
      {pages > 1 && (
        <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground" aria-live="polite">Page {page} of {pages} · {total} offers</p>
          <ul className="flex flex-wrap items-center gap-1">
            <li><Button variant="outline" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page"><ChevronLeft aria-hidden className="size-4" />Previous</Button></li>
            {pageNumbers(page, pages).map((n, i) => (
              <li key={`${n}-${i}`}>
                {n === "…" ? <span aria-hidden className="px-2 text-muted-foreground">…</span>
                  : <Button variant={n === page ? "default" : "outline"} size="sm" aria-label={`Page ${n}`} aria-current={n === page ? "page" : undefined} onClick={() => onPage(n)}>{n}</Button>}
              </li>
            ))}
            <li><Button variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page">Next<ChevronRight aria-hidden className="size-4" /></Button></li>
          </ul>
        </nav>
      )}
    </div>
  );
}
