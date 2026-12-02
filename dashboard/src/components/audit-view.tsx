"use client";

import { useRouter } from "next/navigation";
import { ScrollText } from "lucide-react";
import { PageHeader } from "@gateway/ui/components/page-header";
import { SimpleSelect, TableFrame } from "@gateway/ui/components/form";
import { Alert, AlertDescription } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Label } from "@gateway/ui/components/ui/label";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { EmptyState } from "@/components/empty-state";
import { AUDIT_AREAS, AUDIT_DAYS, type AuditFilters } from "@/lib/audit";

export type AuditEntry = { id: number; ts: string; who: string; what: string; details: string };

function query(f: AuditFilters, before?: string) {
  const p = new URLSearchParams();
  if (f.area) p.set("area", f.area);
  if (f.who) p.set("who", f.who);
  if (f.days !== 30) p.set("days", String(f.days));
  if (f.auto) p.set("auto", "1");
  if (before) p.set("before", before);
  const s = p.toString();
  return `/audit${s ? `?${s}` : ""}`;
}

export function AuditView({ entries, next, isFirstPage, filters, people, error }: {
  entries: AuditEntry[]; next: string | null; isFirstPage: boolean; filters: AuditFilters; people: { id: string; email: string }[]; error: string | null;
}) {
  const router = useRouter();
  const go = (f: Partial<AuditFilters>) => router.push(query({ ...filters, ...f }));
  const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader title="Audit log" description="Who changed what in this organization: keys, members, projects, provider keys, billing and settings. Entries cannot be edited; old ones are removed after the retention period you set in Settings."
        actions={<Button asChild variant="outline"><a href={query(filters).replace("/audit", "/audit/export")}>Export CSV</a></Button>} />

      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <SimpleSelect label="Area" showLabel value={filters.area} onChange={(v) => go({ area: v as AuditFilters["area"] })} className="sm:w-64"
          items={[["", "All areas"], ...Object.entries(AUDIT_AREAS).map(([k, a]) => [k, a.label] as const)]} />
        <SimpleSelect label="Who" showLabel value={filters.who} onChange={(v) => go({ who: v })} className="sm:w-64"
          items={[["", "Everyone"], ["system", "System"], ...people.map((p) => [p.id, p.email] as const)]} />
        <SimpleSelect label="Period" showLabel value={String(filters.days)} onChange={(v) => go({ days: Number(v) })} className="sm:w-44"
          items={AUDIT_DAYS.map((d) => [String(d), d === 365 ? "Last year" : `Last ${d} days`] as const)} />
        <div className="flex items-center gap-2 sm:h-9">
          <Switch id="audit-auto" aria-label="Show automatic changes" checked={filters.auto} onCheckedChange={(v) => go({ auto: v })} />
          <Label htmlFor="audit-auto">Show automatic changes</Label>
          <span className="text-sm text-muted-foreground" aria-hidden>{filters.auto ? "On" : "Off"}</span>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
      ) : entries.length === 0 ? (
        <EmptyState icon={ScrollText} title="No entries for these filters." hint="Try a longer period or another area. Changes to keys, members and settings show up here." />
      ) : (
        <TableFrame>
          <Table>
            <TableHeader>
              <TableRow><TableHead>When</TableHead><TableHead>Who</TableHead><TableHead>What</TableHead><TableHead>Details</TableHead></TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((e) => (
                <TableRow key={e.id} data-testid="audit-row">
                  <TableCell className="whitespace-nowrap text-muted-foreground"><time dateTime={e.ts}>{fmt.format(new Date(e.ts))}</time></TableCell>
                  <TableCell className="max-w-56 truncate" title={e.who}>{e.who}</TableCell>
                  <TableCell className="whitespace-nowrap">{e.what}</TableCell>
                  <TableCell className="min-w-48 text-muted-foreground">{e.details || "–"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}

      {(!isFirstPage || next) && (
        <div className="flex gap-2">
          {!isFirstPage && <Button size="sm" variant="outline" onClick={() => router.push(query(filters))}>Newest</Button>}
          {next && <Button size="sm" variant="outline" onClick={() => router.push(query(filters, next))}>Older →</Button>}
        </div>
      )}
    </div>
  );
}
