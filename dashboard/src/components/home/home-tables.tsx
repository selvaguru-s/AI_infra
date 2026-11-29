import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { TableFrame, Tone } from "@gateway/ui/components/form";
import type { GroupRow } from "@/lib/usage";
import type { LogRow } from "@/lib/logs";

const usd = (v: string | number) => { const n = Number(v); return `$${n >= 1 ? n.toFixed(2) : n.toFixed(4)}`; };

function Small({ title, hint, children }: { title: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Card className="min-w-0 gap-3 py-4">
      <CardHeader className="px-4"><CardTitle className="text-sm">{title}</CardTitle>{hint && <CardDescription className="text-xs">{hint}</CardDescription>}</CardHeader>
      <CardContent className="px-4">{children}</CardContent>
    </Card>
  );
}

/** The five biggest names (models or providers) by spend this month. */
export function TopTable({ title, rows, label }: { title: string; rows: GroupRow[] | null; label: string }) {
  return (
    <Small title={title} hint="This month, by spend">
      {rows === null ? <p className="text-sm text-muted-foreground">Not available right now.</p>
        : rows.length === 0 ? <p className="text-sm text-muted-foreground">Nothing yet.</p>
        : (
          <TableFrame>
            <Table aria-label={title}>
              <TableHeader><TableRow><TableHead className="h-8 text-[11px]">{label}</TableHead><TableHead className="h-8 text-right text-[11px]">Requests</TableHead><TableHead className="h-8 text-right text-[11px]">Spend</TableHead></TableRow></TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.name}><TableCell className="max-w-40 truncate py-2 text-xs font-medium">{r.name || "—"}</TableCell><TableCell className="py-2 text-right font-mono text-xs">{r.requests.toLocaleString("en-US")}</TableCell><TableCell className="py-2 text-right font-mono text-xs">{usd(r.costUsd)}</TableCell></TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        )}
    </Small>
  );
}

const statusWord = (s: number) => (s < 400 ? "OK" : s === 429 ? "Rate limited" : s === 402 ? "Out of credit" : s < 500 ? "Refused" : "Failed");

/** The last few requests: when, model, result (a word and a tone), cost. */
export function RecentRequests({ rows }: { rows: LogRow[] | null }) {
  return (
    <Small title="Recent requests" hint={<>The latest five. <Link href="/logs" className="underline underline-offset-4">See all logs</Link></>}>
      {rows === null ? <p className="text-sm text-muted-foreground">Not available right now.</p>
        : rows.length === 0 ? <p className="text-sm text-muted-foreground">No requests yet. Send one from the Playground.</p>
        : (
          <TableFrame>
            <Table aria-label="Recent requests">
              <TableHeader><TableRow><TableHead className="h-8 text-[11px]">Time</TableHead><TableHead className="h-8 text-[11px]">Model</TableHead><TableHead className="h-8 text-[11px]">Result</TableHead><TableHead className="h-8 text-right text-[11px]">Cost</TableHead></TableRow></TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.request_id}>
                    <TableCell className="py-2 text-xs whitespace-nowrap text-muted-foreground">{new Date(r.created_at.replace(" ", "T") + (r.created_at.endsWith("Z") ? "" : "Z")).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</TableCell>
                    <TableCell className="max-w-40 truncate py-2 font-mono text-xs">{r.model || r.model_requested}</TableCell>
                    <TableCell className="py-2"><Tone tone={r.status < 400 ? "good" : r.status < 500 ? "warn" : "bad"}>{statusWord(r.status)}</Tone></TableCell>
                    <TableCell className="py-2 text-right font-mono text-xs">{usd(r.cost_usd)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        )}
    </Small>
  );
}
