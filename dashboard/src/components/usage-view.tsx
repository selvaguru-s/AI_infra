"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Term } from "@/components/term";
import { PageHeader } from "@gateway/ui/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { BarChart3, CircleAlert } from "lucide-react";
import { SimpleSelect, SwitchField, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { createTagBudget, deleteTagBudget, updateTagBudget } from "@/app/(app)/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { StatCard } from "@/components/stat-card";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import type { CacheRow, DayRow, GroupRow, ModelDay, Summary, TagRow, UsageFilters, UseCaseRow } from "@/lib/usage";
import { useCaseLabel } from "@/lib/usecase";
import { hitRate, pct as ratePct } from "@/lib/cache-math";
import { upRate, type FeedbackRow } from "@/lib/feedback";

export type KeyName = { id: string; name: string; prefix: string };
export type TagBudgetRow = { id: string; tag_key: string; tag_value: string; monthly_budget_usd: number; spent_usd: string };
type Data = {
  summary: Summary; daily: DayRow[]; dailyByModel: ModelDay[]; byModel: GroupRow[]; byProvider: GroupRow[]; byKey: GroupRow[];
  byTag: { keys: string[]; rows: TagRow[] }; mtd: string; cacheDaily: CacheRow[]; cacheByModel: CacheRow[]; byUseCase: UseCaseRow[];
};

/** Caching (module 3.4c): one table, by day or by model. */
function CacheTable({ label, firstCol, rows }: { label: string; firstCol: string; rows: CacheRow[] }) {
  return (
    <TableFrame>
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            <TableHead>{firstCol}</TableHead><TableHead className="text-right">Requests</TableHead><TableHead className="text-right">Exact hits</TableHead>
            <TableHead className="text-right">Semantic hits</TableHead><TableHead className="text-right">Hit rate</TableHead>
            <TableHead className="text-right">Tokens saved</TableHead><TableHead className="text-right">Saved</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && <TableRow><TableCell colSpan={7} className="text-muted-foreground">No requests in this period.</TableCell></TableRow>}
          {rows.map((r) => (
            <TableRow key={r.key} data-testid="cache-row" data-key={r.key} data-requests={r.requests} data-exact={r.exactHits} data-semantic={r.semanticHits} data-saved={r.savedUsd}>
              <TableCell className="font-medium">{r.key}</TableCell>
              <TableCell className="text-right font-mono">{int(r.requests)}</TableCell>
              <TableCell className="text-right font-mono">{int(r.exactHits)}</TableCell>
              <TableCell className="text-right font-mono">{int(r.semanticHits)}</TableCell>
              <TableCell className="text-right font-mono">{ratePct(hitRate(r))}</TableCell>
              <TableCell className="text-right font-mono">{int(r.savedTokens)}</TableCell>
              <TableCell className="text-right font-mono">{usd(r.savedUsd)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

// black-and-white charts: greys from the theme (they flip in dark mode); red is kept for errors only
const PALETTE = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-5)", "var(--chart-4)"];
const OTHER = "var(--chart-4)";
const ERR = "var(--destructive)";
// chart tooltips follow the theme (recharts defaults to a white box, which is unreadable in dark mode)
const TIP = { background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, color: "var(--popover-foreground)", fontSize: 12 } as const;
const CURSOR = { fill: "var(--secondary)", opacity: 0.6 };

const usd = (n: number | string) => {
  const v = Number(n);
  if (v === 0) return "$0.00";
  if (Math.abs(v) >= 100) return `$${v.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  if (Math.abs(v) >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(Math.abs(v) >= 0.01 ? 4 : 6)}`;
};
const int = (n: number) => n.toLocaleString();
const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(a / b >= 0.1 ? 1 : 2)}%` : "—");
const ms = (n: number | null) => (n === null ? "—" : `${Math.round(n)} ms`);

function Kpi({ id, title, value, raw, hint }: { id: string; title: string; value: string; raw: string | number | null; hint?: string }) {
  return (
    <div className="flex flex-col gap-1 bg-background p-4">
      <span className="text-xs text-muted-foreground">{title}</span>
      <span className="font-mono text-2xl font-semibold tracking-tight" data-testid={`kpi-${id}`} data-value={raw ?? ""}>{value}</span>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

function Pick({ label, value, onChange, items, width = "w-44" }: { label: string; value: string; onChange: (v: string) => void; items: readonly (readonly [string, string])[]; width?: string }) {
  return (
    <SimpleSelect label={label} value={value} onChange={onChange} items={items} className={width} />
  );
}

function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader><CardTitle className="text-sm font-medium">{title}</CardTitle></CardHeader>
      <CardContent><div className="h-64 w-full text-xs text-muted-foreground">{children}</div></CardContent>
    </Card>
  );
}

/** By use case (module 3.11b): what the requests were for, and what each kind costs. */
function UseCaseTable({ rows, range, scope }: { rows: UseCaseRow[]; range: string; scope: string }) {
  const total = rows.reduce((a, r) => a + r.requests, 0);
  const logsRange = range === "mtd" ? "30d" : range;
  return (
    <TableFrame>
      <Table aria-label="Usage by use case">
        <TableHeader>
          <TableRow>
            <TableHead>Use case</TableHead><TableHead className="text-right">Requests</TableHead><TableHead className="text-right">Share</TableHead><TableHead className="text-right">Errors</TableHead>
            <TableHead className="text-right">Cost</TableHead><TableHead className="text-right">Avg difficulty</TableHead><TableHead className="text-right">Median speed</TableHead><TableHead>Languages</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && <TableRow><TableCell colSpan={8} className="text-muted-foreground">No requests in this period.</TableCell></TableRow>}
          {rows.map((r) => (
            <TableRow key={r.useCase || "none"} data-testid="usecase-row" data-usecase={r.useCase} data-requests={r.requests} data-errors={r.errors} data-cost={r.costUsd} data-difficulty={r.avgDifficulty ?? ""}>
              <TableCell className="font-medium"><Link href={`/logs?range=${logsRange}&scope=${scope}&useCase=${r.useCase || "none"}`} className="link">{useCaseLabel(r.useCase)}</Link></TableCell>
              <TableCell className="text-right font-mono">{int(r.requests)}</TableCell>
              <TableCell className="text-right font-mono">{total > 0 ? `${((r.requests / total) * 100).toFixed(1)}%` : "—"}</TableCell>
              <TableCell className="text-right font-mono">{int(r.errors)}</TableCell>
              <TableCell className="text-right font-mono">{usd(r.costUsd)}</TableCell>
              <TableCell className="text-right font-mono">{r.avgDifficulty === null ? "—" : r.avgDifficulty.toFixed(1)}</TableCell>
              <TableCell className="text-right font-mono">{r.p50 === null ? "—" : `${Math.round(r.p50)} ms`}</TableCell>
              <TableCell className="text-sm text-muted-foreground">{r.languages.join(", ") || "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

function GroupTable({ label, firstCol, rows, nameOf, showFailover }: { label: string; firstCol: string; rows: GroupRow[]; nameOf: (r: GroupRow) => string; showFailover?: boolean }) {
  const cols = showFailover ? 10 : 8;
  return (
    <TableFrame>
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            <TableHead>{firstCol}</TableHead>
            <TableHead className="text-right">Requests</TableHead>
            <TableHead className="text-right">Tokens in / out</TableHead>
            <TableHead className="text-right">Spend</TableHead>
            <TableHead className="text-right">Avg / request</TableHead>
            <TableHead className="text-right">Error rate</TableHead>
            {showFailover && <TableHead className="text-right"><Term k="failover">Failover</Term> rate</TableHead>}
            <TableHead className="text-right">p50</TableHead>
            <TableHead className="text-right"><Term k="p95">p95</Term></TableHead>
            {showFailover && <TableHead className="text-right"><Term k="ttft">TTFT</Term> p50</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && <TableRow><TableCell colSpan={cols} className="p-0"><div className="sticky left-0 w-[min(100%,calc(100vw-3rem))]"><EmptyState icon={BarChart3} title="No data in this period" hint="Send a request through the gateway, or pick a longer period." /></div></TableCell></TableRow>}
          {rows.map((r) => (
            <TableRow key={r.name}>
              {/* a row header, so each row is announced by its name */}
              <th scope="row" className="p-2 text-left align-middle font-medium whitespace-nowrap">{nameOf(r)}</th>
              <TableCell className="text-right font-mono">{int(r.requests)}</TableCell>
              <TableCell className="text-right font-mono">{int(r.promptTokens)} / {int(r.completionTokens)}</TableCell>
              <TableCell className="text-right font-mono"><span data-testid="cell-spend" data-value={r.costUsd}>{usd(r.costUsd)}</span></TableCell>
              <TableCell className="text-right font-mono">{r.requests > 0 ? usd(Number(r.costUsd) / r.requests) : "—"}</TableCell>
              <TableCell className="text-right font-mono">{pct(r.errors, r.requests)}</TableCell>
              {showFailover && <TableCell className="text-right font-mono">{pct(r.failovers, r.requests)}</TableCell>}
              <TableCell className="text-right font-mono">{ms(r.p50)}</TableCell>
              <TableCell className="text-right font-mono">{ms(r.p95)}</TableCell>
              {showFailover && <TableCell className="text-right font-mono">{ms(r.ttftP50)}</TableCell>}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

export type { FeedbackRow } from "@/lib/feedback";


function FeedbackTable({ rows }: { rows: FeedbackRow[] | null }) {
  return (
    <TableFrame>
      <Table aria-label="Feedback by model">
        <TableHeader><TableRow><TableHead>Model</TableHead><TableHead className="text-right">Ratings</TableHead><TableHead className="text-right">Good / Bad</TableHead><TableHead className="text-right">Thumbs-up rate</TableHead><TableHead className="text-right">Average score</TableHead></TableRow></TableHeader>
        <TableBody>
          {rows === null && <TableRow><TableCell colSpan={5} className="text-[color:var(--destructive-text)]">Feedback could not be loaded.</TableCell></TableRow>}
          {rows !== null && rows.length === 0 && (
            <TableRow><TableCell colSpan={5} className="text-muted-foreground">No feedback in this period. Rate requests in Logs, or send it from your app (see Help).</TableCell></TableRow>
          )}
          {(rows ?? []).map((r) => {
            const rate = upRate(r);
            return (
              <TableRow key={r.model} data-testid="feedback-row" data-model={r.model} data-ratings={r.ratings} data-ups={r.ups} data-downs={r.downs}>
                <TableCell className="font-medium">{r.model}</TableCell>
                <TableCell className="text-right font-mono">{int(Number(r.ratings))}</TableCell>
                <TableCell className="text-right font-mono">{int(Number(r.ups))} / {int(Number(r.downs))}</TableCell>
                <TableCell className="text-right font-mono">{rate === null ? "—" : `${Math.round(rate * 100)}%`}</TableCell>
                <TableCell className="text-right font-mono">{Number(r.avg_score).toFixed(2)}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TableFrame>
  );
}

export function UsageView({ filters, data, error, projectName, keyNames, budgets, canManageBudgets, orgId, mtd, projection, generatedAt, feedback = [] }: {
  filters: UsageFilters; data: Data | null; error: string | null; projectName: string | null; keyNames: KeyName[]; budgets: TagBudgetRow[];
  canManageBudgets: boolean; orgId: string; mtd: string; projection: { projected: number; low: boolean; elapsedDays: number }; generatedAt: string; feedback?: FeedbackRow[] | null;
}) {
  const router = useRouter();
  const [live, setLive] = useState(true);
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();

  // "realtime": poll the server every 30 s (ClickHouse sees new requests about a second after they finish)
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => router.refresh(), 30_000);
    return () => clearInterval(t);
  }, [live, router]);

  const go = (patch: Partial<UsageFilters>) => {
    const f = { ...filters, ...patch };
    const p = new URLSearchParams();
    if (f.range !== "30d") p.set("range", f.range);
    if (f.scope !== "project") p.set("scope", f.scope);
    if (f.tagKey !== "customer") p.set("tag", f.tagKey);
    router.push(`/usage${p.size ? `?${p}` : ""}`);
  };

  const s = data?.summary;
  const models = useMemo(() => {
    const totals = new Map<string, number>();
    for (const r of data?.dailyByModel ?? []) totals.set(r.model, (totals.get(r.model) ?? 0) + r.costUsd);
    const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m]) => m);
    return { top, hasOther: totals.size > top.length };
  }, [data]);
  const stacked = useMemo(() => {
    const byDay = new Map<string, Record<string, number | string>>();
    for (const d of data?.daily ?? []) byDay.set(d.day, { day: d.day });
    for (const r of data?.dailyByModel ?? []) {
      const row = byDay.get(r.day) ?? { day: r.day };
      const k = models.top.includes(r.model) ? r.model : "other";
      row[k] = Number(row[k] ?? 0) + r.costUsd;
      byDay.set(r.day, row);
    }
    return [...byDay.values()].sort((a, b) => String(a.day).localeCompare(String(b.day)));
  }, [data, models]);

  const keyName = (r: GroupRow) => {
    const k = keyNames.find((x) => x.id === r.name);
    return k ? `${k.name} (${k.prefix}…)` : `key …${r.name.slice(-4)}`;
  };

  return (
    <div className="mx-auto flex max-w-[1400px] flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <PageHeader title="Usage" description={`${filters.scope === "org" ? "All projects" : `Project: ${projectName ?? "none"}`} · UTC · updated ${new Date(generatedAt).toISOString().slice(11, 19)}`} />
        <div className="flex flex-wrap items-center gap-2">
          <Pick label="Period" value={filters.range} onChange={(v) => go({ range: v as UsageFilters["range"] })} items={[["7d", "Last 7 days"], ["30d", "Last 30 days"], ["mtd", "This month"]]} />
          <Pick label="Scope" value={filters.scope} onChange={(v) => go({ scope: v as UsageFilters["scope"] })} items={[["project", "This project"], ["org", "All projects"]]} width="w-40" />
          <SwitchField label="Live (30 s)" checked={live} onChange={setLive} />
        </div>
      </div>

      {error && (<Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>)}

      {s && (
        <>
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-4">
            <Kpi id="spend" title="Spend (period)" value={usd(s.costUsd)} raw={s.costUsd} hint={Number(s.savedCostUsd) > 0 ? `Cache saved ${usd(s.savedCostUsd)}` : undefined} />
            <Kpi id="mtd" title="Spend this month" value={usd(mtd)} raw={mtd} />
            <Kpi id="projected" title="Projected month-end" value={usd(projection.projected)} raw={projection.projected} hint={projection.low ? "Low confidence: less than 3 days of the month have passed" : `Based on ${projection.elapsedDays.toFixed(1)} days of this month`} />
            <Kpi id="saved" title="Saved by cache" value={usd(s.savedCostUsd)} raw={s.savedCostUsd} hint={`${int(s.cacheHits + s.semanticHits)} cache hits`} />
            <Kpi id="requests" title="Requests" value={int(s.requests)} raw={s.requests} />
            <Kpi id="errors" title="Errors" value={int(s.errors)} raw={s.errors} hint={`Error rate ${pct(s.errors, s.requests)}`} />
            <Kpi id="tokens-in" title="Input tokens" value={int(s.promptTokens)} raw={s.promptTokens} hint={`${int(s.cachedTokens)} served from provider cache`} />
            <Kpi id="tokens-out" title="Output tokens" value={int(s.completionTokens)} raw={s.completionTokens} />
            <Kpi id="p50" title="Latency p50" value={ms(s.latencyP50)} raw={s.latencyP50} />
            <Kpi id="p95" title="Latency p95" value={ms(s.latencyP95)} raw={s.latencyP95} />
            <Kpi id="ttft" title="Time to first token p50" value={ms(s.ttftP50)} raw={s.ttftP50} hint={`${int(s.ttftCount)} streamed requests`} />
            <Kpi id="failovers" title="Failover rate" value={pct(s.failovers, s.requests)} raw={s.failovers} hint={`${int(s.failovers)} requests needed more than one route`} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <ChartCard title="Spend per day, by model">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={stacked}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis tickFormatter={(v: number) => usd(v)} stroke="currentColor" width={70} />
                  <Tooltip formatter={(v) => usd(Number(v))} contentStyle={TIP} cursor={CURSOR} />
                  <Legend />
                  {models.top.map((m, i) => (<Bar key={m} dataKey={m} stackId="a" fill={PALETTE[i % PALETTE.length]} />))}
                  {models.hasOther && <Bar dataKey="other" stackId="a" fill={OTHER} />}
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>
            <ChartCard title="Requests and errors per day">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data?.daily}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis stroke="currentColor" width={50} />
                  <Tooltip contentStyle={TIP} cursor={CURSOR} />
                  <Legend />
                  <Bar dataKey="requests" name="Requests" fill={PALETTE[0]} />
                  <Bar dataKey="errors" name="Errors" fill={ERR} />
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>
            <ChartCard title="Tokens per day">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data?.daily}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis stroke="currentColor" width={60} />
                  <Tooltip contentStyle={TIP} cursor={CURSOR} />
                  <Legend />
                  <Line type="monotone" dataKey="promptTokens" name="Input" stroke={PALETTE[0]} dot={false} strokeWidth={2} />
                  <Line type="monotone" dataKey="completionTokens" name="Output" stroke={PALETTE[2]} strokeDasharray="5 3" dot={false} strokeWidth={2} />
                </LineChart>
              </ResponsiveContainer>
            </ChartCard>
            <Card>
              <CardHeader>
                <CardTitle className="text-sm font-medium">Top customers by spend</CardTitle>
                <CardDescription>Grouped by the tag below (send <code>X-Gateway-Tags: customer=acme</code>).</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <Pick label="Tag" value={filters.tagKey} onChange={(v) => go({ tagKey: v })} items={(data?.byTag.keys.length ? data.byTag.keys : [filters.tagKey]).map((k) => [k, k] as const)} width="w-56" />
                <TableFrame>
                  <Table aria-label="Top customers">
                    <TableHeader><TableRow><TableHead>{filters.tagKey}</TableHead><TableHead className="text-right">Requests</TableHead><TableHead className="text-right">Tokens in / out</TableHead><TableHead className="text-right">Spend</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {(data?.byTag.rows ?? []).length === 0 && <TableRow><TableCell colSpan={4} className="text-muted-foreground">No tagged requests in this period.</TableCell></TableRow>}
                      {(data?.byTag.rows ?? []).map((r) => (
                        <TableRow key={r.value}>
                          <TableCell className="font-medium">{r.value}</TableCell>
                          <TableCell className="text-right font-mono">{int(r.requests)}</TableCell>
                          <TableCell className="text-right font-mono">{int(r.promptTokens)} / {int(r.completionTokens)}</TableCell>
                          <TableCell className="text-right font-mono"><span data-testid="tag-spend" data-tag={r.value} data-value={r.costUsd}>{usd(r.costUsd)}</span></TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableFrame>
              </CardContent>
            </Card>
          </div>

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold tracking-tight">By model</h2>
            <GroupTable label="Usage by model" firstCol="Model" rows={data!.byModel} nameOf={(r) => r.name || "(none)"} />
          </section>
          <section className="flex flex-col gap-2" aria-labelledby="usecase-h">
            <h2 id="usecase-h" className="text-lg font-semibold tracking-tight">By use case</h2>
            <p className="text-sm text-muted-foreground">What your requests are for, worked out after each answer by a small background classifier. Requests that were not labelled (failed, system keys, very large, or from before this feature) show as “Not labelled”. Click a row to see its requests.</p>
            <UseCaseTable rows={data!.byUseCase} range={filters.range} scope={filters.scope} />
          </section>
          <section className="flex flex-col gap-3" aria-labelledby="caching-h">
            <h2 id="caching-h" className="text-lg font-semibold tracking-tight">Caching</h2>
            <p className="text-sm text-muted-foreground">
              Answers served without calling a model. <strong>Exact</strong>: the same request was seen before. <strong>Semantic</strong>: a question with the
              same meaning was seen before. Turn them on per project in <Link href="/settings" className="link">Settings</Link>.
            </p>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="cache-kpis">
              <StatCard label="Hit rate" value={<span data-testid="cache-hit-rate">{ratePct(hitRate({ requests: s.requests, exactHits: s.cacheHits, semanticHits: s.semanticHits }))}</span>} />
              <StatCard label="Exact hits" value={<span data-testid="cache-exact">{int(s.cacheHits)}</span>} />
              <StatCard label="Semantic hits" value={<span data-testid="cache-semantic">{int(s.semanticHits)}</span>} />
              <StatCard label="Saved" value={<span data-testid="cache-saved" data-value={s.savedCostUsd}>{usd(s.savedCostUsd)}</span>}>
                <span className="text-xs text-muted-foreground" data-testid="cache-saved-tokens">{int(s.savedTokens)} tokens not sent to a model</span>
              </StatCard>
            </div>
            <CacheTable label="Caching by day" firstCol="Day (UTC)" rows={data!.cacheDaily} />
            <CacheTable label="Caching by model" firstCol="Model" rows={data!.cacheByModel} />
          </section>
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold tracking-tight">Feedback by model</h2>
            <p className="text-sm text-muted-foreground">Ratings from your app (<code>POST /v1/feedback</code>) and from your team in Logs, by when they were given.</p>
            <FeedbackTable rows={feedback} />
          </section>
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold tracking-tight">By provider</h2>
            <GroupTable label="Usage by provider" firstCol="Provider" rows={data!.byProvider} nameOf={(r) => r.name || "(none: answered from cache or rejected)"} showFailover />
          </section>
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-semibold tracking-tight">Top API keys</h2>
            <GroupTable label="Usage by key" firstCol="Key" rows={data!.byKey} nameOf={keyName} />
          </section>
        </>
      )}

      <BudgetsCard orgId={orgId} budgets={budgets} canManage={canManageBudgets} flash={flash} setFlash={setFlash} pending={pending} start={start} />
    </div>
  );
}

function BudgetsCard({ orgId, budgets, canManage, flash, setFlash, pending, start }: {
  orgId: string; budgets: TagBudgetRow[]; canManage: boolean; flash: Flash; setFlash: (f: Flash) => void; pending: boolean; start: (fn: () => Promise<void>) => void;
}) {
  const [key, setKey] = useState("customer");
  const [value, setValue] = useState("");
  const [amount, setAmount] = useState("");
  const [edit, setEdit] = useState<TagBudgetRow | null>(null);
  const [editAmount, setEditAmount] = useState("");

  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void) =>
    start(async () => {
      const r = await fn();
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
      if (r.ok) after?.();
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Customer budgets</CardTitle>
        <CardDescription>
          Cap a customer&apos;s spend per month across all your keys: requests carrying their tag get HTTP 402 once the budget is used up. Spend counts calendar months (UTC).
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        {canManage && (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => createTagBudget(orgId, key, value, Number(amount)), () => { setValue(""); setAmount(""); });
            }}
          >
            <TextInput label="Tag" value={key} onChange={setKey} placeholder="customer" className="w-40" />
            <TextInput label="Value" value={value} onChange={setValue} placeholder="acme" className="w-56" />
            <TextInput label="Monthly budget (USD)" value={amount} onChange={setAmount} inputMode="decimal" placeholder="50" className="w-40" />
            <Button type="submit" disabled={pending || value.trim() === "" || amount.trim() === ""}>Add budget</Button>
          </form>
        )}
        <TableFrame>
          <Table aria-label="Customer budgets">
            <TableHeader><TableRow><TableHead>Tag</TableHead><TableHead className="text-right">Monthly budget</TableHead><TableHead className="text-right">Spent this month</TableHead><TableHead>Status</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
            <TableBody>
              {budgets.length === 0 && <TableRow><TableCell colSpan={5} className="text-muted-foreground">No customer budgets yet.</TableCell></TableRow>}
              {budgets.map((b) => {
                const used = b.monthly_budget_usd > 0 ? Number(b.spent_usd) / b.monthly_budget_usd : Number(b.spent_usd) > 0 ? Infinity : 1;
                const state: [string, "bad" | "warn" | "good"] = used >= 1 ? ["Over budget", "bad"] : used >= 0.8 ? ["80%+ used", "warn"] : ["OK", "good"];
                return (
                  <TableRow key={b.id}>
                    <TableCell className="font-medium">{b.tag_key}={b.tag_value}</TableCell>
                    <TableCell className="text-right font-mono">{usd(b.monthly_budget_usd)}</TableCell>
                    <TableCell className="text-right font-mono">{usd(b.spent_usd)} ({Number.isFinite(used) ? `${Math.round(used * 100)}%` : "—"})</TableCell>
                    <TableCell><Tone tone={state[1]}>{state[0]}</Tone></TableCell>
                    <TableCell>
                      {canManage && (
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="outline" onClick={() => { setEdit(b); setEditAmount(String(b.monthly_budget_usd)); }}>Edit</Button>
                          <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" disabled={pending} onClick={() => run(() => deleteTagBudget(b.id))}>Delete</Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      </CardContent>

      <Dialog
        isOpen={edit !== null}
        onClose={() => setEdit(null)}
        title={`Budget for ${edit?.tag_key}=${edit?.tag_value}`}
        footer={<><Button variant="ghost" onClick={() => setEdit(null)}>Cancel</Button><Button disabled={pending} onClick={() => edit && run(() => updateTagBudget(edit.id, Number(editAmount)), () => setEdit(null))}>Save</Button></>}
      >
        <TextInput label="Monthly budget (USD)" value={editAmount} onChange={setEditAmount} inputMode="decimal" />
      </Dialog>
    </Card>
  );
}
