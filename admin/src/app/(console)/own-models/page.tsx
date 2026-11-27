import Link from "next/link";
import { PageHeader } from "@gateway/ui/components/page-header";
import { TableFrame } from "@gateway/ui/components/form";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { requireOperator } from "@/lib/operator";
import { ACTION_STATUSES, isStatus, STATUS_WORD, STATUSES, titleOf, type Queue } from "@/lib/own-models";

/** The queue of own-model requests from every customer (Phase 5). The database function lets only platform operators through. */
export default async function OwnModelsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { supabase } = await requireOperator();
  const sp = await searchParams;
  const status = isStatus(sp.status) ? sp.status : null;
  const { data, error } = await supabase.rpc("platform_list_own_models", { p_status: status });
  if (error || !data) throw new Error(`own models: ${error?.message ?? "no data"}`);
  const q = data as Queue;
  const total = Object.values(q.counts).reduce((a, b) => a + (b ?? 0), 0);
  const todo = ACTION_STATUSES.reduce((a, s) => a + (q.counts[s] ?? 0), 0);
  const tabs: [string, string, number][] = [["", "All", total], ...STATUSES.map((s) => [s, STATUS_WORD[s], q.counts[s] ?? 0] as [string, string, number])];
  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4">
      <PageHeader title="Own models" description={`Requests from customers for a model trained on their data. ${todo} need${todo === 1 ? "s" : ""} something from you (a price, or training).`} />
      <nav aria-label="Filter by status" className="flex flex-wrap gap-2">
        {tabs.map(([s, label, n]) => (
          <Link key={s || "all"} href={s ? `/own-models?status=${s}` : "/own-models"} aria-current={(status ?? "") === s ? "page" : undefined}
            className="rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-secondary aria-[current=page]:border-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground">
            {label} <span className="tabular-nums">({n})</span>
          </Link>
        ))}
      </nav>
      <TableFrame>
        <Table aria-label="Own-model requests">
          <TableHeader>
            <TableRow><TableHead>Request</TableHead><TableHead>Status</TableHead><TableHead>Customer</TableHead><TableHead>Base model</TableHead><TableHead>Replaces</TableHead>
              <TableHead className="text-right">Examples</TableHead><TableHead className="text-right">Price</TableHead><TableHead>Asked</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {q.requests.length === 0 && <TableRow><TableCell colSpan={8} className="text-muted-foreground">No requests here.</TableCell></TableRow>}
            {q.requests.map((r) => (
              <TableRow key={r.id} data-testid="queue-row" data-status={r.status}>
                <TableCell><Link className="font-medium underline" href={`/own-models/${r.id}`}>{titleOf(r)}</Link><div className="text-xs text-muted-foreground">{r.dataset_name} v{r.dataset_version}</div></TableCell>
                <TableCell><Badge variant="outline">{STATUS_WORD[r.status]}</Badge></TableCell>
                <TableCell><div>{r.org_name}</div><div className="text-xs text-muted-foreground">{r.customer_email ?? "—"} · {r.project_name}</div></TableCell>
                <TableCell>{r.base_model_label}</TableCell>
                <TableCell>{r.source_model}</TableCell>
                <TableCell className="text-right tabular-nums">{r.train_examples.toLocaleString("en-US")} + {r.held_out_examples.toLocaleString("en-US")}</TableCell>
                <TableCell className="text-right tabular-nums">{r.train_price_usd === null ? "—" : `$${Number(r.train_price_usd).toFixed(2)}`}</TableCell>
                <TableCell><time dateTime={r.created_at}>{r.created_at.slice(0, 10)}</time></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>
    </div>
  );
}
