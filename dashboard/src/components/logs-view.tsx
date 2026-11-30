"use client";

import { DIFFICULTY_WORDS, NOT_LABELLED, USE_CASES, useCaseLabel } from "@/lib/usecase";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { CircleAlert, ListFilter, ScrollText, ThumbsDown, ThumbsUp } from "lucide-react";
import { toast } from "sonner";
import { SimpleSelect, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Alert, AlertTitle } from "@gateway/ui/components/ui/alert";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { getFeedback, getLogDetail, getTrace, giveFeedback, type FeedbackItem } from "@/app/(app)/actions";
import { PageHeader } from "@gateway/ui/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { describeFilter } from "@/lib/log-filter";
import type { LogDetail, LogFilters, LogRow, SpanRow } from "@/lib/logs";

type Options = { models: string[]; keys: string[]; providers: string[] };

const RANGES = [["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["custom", "Custom range"]] as const;
const STATUSES = [["", "Any status"], ["ok", "Success"], ["client", "Client error (4xx)"], ["server", "Server error (5xx)"], ["budget", "Over budget (402)"], ["ratelimit", "Rate limited (429)"]] as const;
const CACHES = [["", "Any cache"], ["hit", "Cache hit"], ["miss", "Cache miss"], ["bypass", "Cache bypass"]] as const;

function statusTone(s: number): "good" | "warn" | "bad" {
  return s < 400 ? "good" : s < 500 ? "warn" : "bad";
}

function Pick({ label, value, onChange, items, width = "w-44" }: { label: string; value: string; onChange: (v: string) => void; items: readonly (readonly [string, string])[]; width?: string }) {
  return (
    <SimpleSelect label={label} value={value} onChange={onChange} items={items} className={width} />
  );
}

const ANY = "";
const pretty = (s: string | null) => {
  if (!s) return "";
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
};

export function LogsView({ rows, next, filters, options, error, projectName, canSettings, baseQuery, isFirstPage }: {
  rows: LogRow[]; next: string | null; filters: LogFilters; options: Options; error: string | null; projectName: string | null; canSettings: boolean; baseQuery: string; isFirstPage: boolean;
}) {
  const router = useRouter();
  const [f, setF] = useState({
    range: filters.range, from: filters.from ?? "", to: filters.to ?? "", model: filters.model ?? ANY, key: filters.key ?? ANY, provider: filters.provider ?? ANY,
    status: filters.status ?? ANY, cache: filters.cache ?? ANY, tag: filters.tag ?? "", minCost: filters.minCost?.toString() ?? "", scope: filters.scope,
    session: filters.session ?? "", trace: filters.trace ?? "", useCase: filters.useCase ?? ANY,
  });
  const set = (patch: Partial<typeof f>) => setF({ ...f, ...patch });
  const [detail, setDetail] = useState<{ row: LogRow; data: LogDetail | null; error: string | null; spans: SpanRow[] | null } | null>(null);
  const [pending, start] = useTransition();
  const [filtersOpen, setFiltersOpen] = useState(false);

  function query(extra: Record<string, string> = {}) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...f, ...extra })) if (v !== "" && !(k === "scope" && v === "project") && !((k === "from" || k === "to") && f.range !== "custom")) p.set(k, v);
    return p.toString();
  }
  const apply = () => router.push(`/logs?${query()}`);
  const reset = () => router.push("/logs");

  function open(row: LogRow) {
    setDetail({ row, data: null, error: null, spans: null });
    start(async () => {
      const [r, t] = await Promise.all([getLogDetail(row.request_id), getTrace(row.request_id)]);
      setDetail({ row, data: r.ok ? r.detail : null, error: r.ok ? null : r.error, spans: t.ok ? t.spans : [] });
    });
  }

  const optionItems = (list: string[], current: string, any: string): (readonly [string, string])[] => [["", any], ...[...new Set([...(current ? [current] : []), ...list])].map((x) => [x, x] as const)];

  return (
    <div className="mx-auto flex max-w-[1400px] flex-col gap-4">
      <PageHeader
        title="Logs"
        description={`${filters.scope === "org" ? "All projects" : `Project: ${projectName ?? "none"}`} · times in UTC`}
        actions={<Button variant="outline" onClick={() => { window.location.href = `/logs/export?${query()}`; }}>Export CSV</Button>}
      />

      {/* on small screens the many filters fold away behind one button */}
      <Button variant="outline" className="self-start md:hidden" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
        <ListFilter className="size-4" aria-hidden />{filtersOpen ? "Hide filters" : "Filters"}
      </Button>
      <div className={`${filtersOpen ? "flex" : "hidden md:flex"} flex-wrap items-end gap-2`}>
        <Pick label="Time range" value={f.range} onChange={(v) => set({ range: v as typeof f.range })} items={RANGES} />
        {f.range === "custom" && (
          <>
            <TextInput label="From" type="date" value={f.from} onChange={(v) => set({ from: v })} />
            <TextInput label="To" type="date" value={f.to} onChange={(v) => set({ to: v })} />
          </>
        )}
        <Pick label="Scope" value={f.scope} onChange={(v) => set({ scope: v as typeof f.scope })} items={[["project", "This project"], ["org", "All projects"]]} width="w-40" />
        <Pick label="Model" value={f.model} onChange={(v) => set({ model: v })} items={optionItems(options.models, f.model, "Any model")} />
        <Pick label="Key" value={f.key} onChange={(v) => set({ key: v })} items={optionItems(options.keys, f.key, "Any key")} />
        <Pick label="Provider" value={f.provider} onChange={(v) => set({ provider: v })} items={optionItems(options.providers, f.provider, "Any provider")} />
        <Pick label="Status" value={f.status} onChange={(v) => set({ status: v as typeof f.status })} items={STATUSES} width="w-52" />
        <Pick label="Cache" value={f.cache} onChange={(v) => set({ cache: v as typeof f.cache })} items={CACHES} width="w-40" />
        <Pick label="Use case" value={f.useCase} onChange={(v) => set({ useCase: v })} items={[[ANY, "Any use case"], ...USE_CASES.map(([id, label]) => [id, label] as const), [NOT_LABELLED, "Not labelled"]]} width="w-52" />
        <TextInput label="Tag" value={f.tag} onChange={(v) => set({ tag: v })} placeholder="customer=acme" className="w-48" />
        <TextInput label="Session id" value={f.session} onChange={(v) => set({ session: v })} placeholder="agent-run-42" className="w-44" />
        <TextInput label="Trace id" value={f.trace} onChange={(v) => set({ trace: v })} placeholder="trace id" className="w-56" />
        <TextInput label="Cost ≥ (USD)" value={f.minCost} onChange={(v) => set({ minCost: v })} placeholder="0.01" className="w-36" />
        <Button onClick={apply}>Apply</Button>
        <Button variant="ghost" onClick={reset}>Reset</Button>
      </div>

      {error && (
        <Alert variant="destructive" role="alert"><CircleAlert aria-hidden /><AlertTitle className="line-clamp-none">{error}</AlertTitle></Alert>
      )}

      <TableFrame>
        <Table aria-label="Request log">
          <TableHeader>
            <TableRow>
              <TableHead>Time (UTC)</TableHead><TableHead>Status</TableHead><TableHead>Model</TableHead><TableHead>Route</TableHead><TableHead>Key</TableHead><TableHead>Tags</TableHead>
              <TableHead className="text-right">In</TableHead><TableHead className="text-right">Out</TableHead><TableHead className="text-right">Cost (USD)</TableHead><TableHead className="text-right">Latency</TableHead><TableHead className="text-right">TTFT</TableHead><TableHead className="text-right">Failovers</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && <TableRow><TableCell colSpan={12} className="p-0"><div className="sticky left-0 w-[min(100%,calc(100vw-3rem))]"><EmptyState icon={ScrollText} title="No requests match these filters." hint="Widen the time range or reset the filters. Requests appear here a few seconds after they are made." /></div></TableCell></TableRow>}
            {rows.map((r) => (
              <TableRow key={r.request_id} tabIndex={0} className="cursor-pointer" onClick={() => open(r)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(r); } }}>
                <th scope="row" className="p-2 text-left align-middle font-mono text-xs font-normal whitespace-nowrap">{r.created_at.replace(/\.\d+$/, "")}</th>
                <TableCell><Tone tone={statusTone(r.status)}>{r.status}</Tone>{r.cache === "hit" && <Badge variant="outline" className="ml-1">cache</Badge>}</TableCell>
                <TableCell>{r.model || r.model_requested}</TableCell>
                <TableCell>{r.provider}{r.credential_source === "byok" ? " (BYOK)" : ""}</TableCell>
                <TableCell><code className="text-xs">{r.key_prefix}</code></TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">{Object.entries(r.tags ?? {}).map(([k, v]) => (<Badge key={k} variant="secondary">{k}={v}</Badge>))}</div>
                </TableCell>
                <TableCell className="text-right font-mono">{r.prompt_tokens}</TableCell>
                <TableCell className="text-right font-mono">{r.completion_tokens}</TableCell>
                <TableCell className="text-right font-mono">{Number(r.cost_usd).toFixed(6)}</TableCell>
                <TableCell className="text-right font-mono">{r.latency_ms} ms</TableCell>
                <TableCell className="text-right font-mono">{r.ttft_ms ?? ""}</TableCell>
                <TableCell className="text-right font-mono">{Math.max(r.attempts - 1, 0)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableFrame>

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>{rows.length} row{rows.length === 1 ? "" : "s"} on this page · click a row for details</span>
        <div className="flex gap-2">
          {!isFirstPage && <Button size="sm" variant="outline" onClick={() => router.push(`/logs${baseQuery ? `?${baseQuery}` : ""}`)}>Newest</Button>}
          {next && <Button size="sm" variant="outline" onClick={() => router.push(`/logs?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(baseQuery)), before: next })}`)}>Older →</Button>}
        </div>
      </div>

      {/* request details: a side sheet on desktop, full screen on phones */}
      <Sheet open={detail !== null} onOpenChange={(o) => !o && setDetail(null)}>
        <SheetContent side="right" className="w-full gap-0 overflow-y-auto sm:max-w-xl" aria-describedby={undefined}>
          <SheetHeader className="border-b">
            <SheetTitle className="pr-8 font-mono text-sm break-all">Request {detail?.row.request_id}</SheetTitle>
          </SheetHeader>
          <div className="flex flex-col gap-6 p-4 text-sm">
            {detail && <FeedbackPanel key={detail.row.request_id} row={detail.row} />}
            {detail && <DetailBody row={detail.row} data={detail.data} error={detail.error} spans={detail.spans} loading={pending} canSettings={canSettings} />}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function KV({ k, v }: { k: string; v: React.ReactNode }) {
  return (<><dt className="text-muted-foreground">{k}</dt><dd className="break-all">{v === "" || v === null ? "—" : v}</dd></>);
}

function DetailBody({ row: r, data, error, spans, loading, canSettings }: { row: LogRow; data: LogDetail | null; error: string | null; spans: SpanRow[] | null; loading: boolean; canSettings: boolean }) {
  const attempts = r.route_trail ? r.route_trail.split(",") : [];
  return (
    <>
      <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1">
        <KV k="Time (UTC)" v={r.created_at} />
        <KV k="Status" v={<Tone tone={statusTone(r.status)}>{r.status}</Tone>} />
        <KV k="Error code" v={r.error_code} />
        <KV k="Provider filter" v={describeFilter(r.filtered, r.filter_detail) ? <span data-testid="provider-filter">{describeFilter(r.filtered, r.filter_detail)}</span> : ""} />
        <KV k="API" v={`${r.api}${r.stream ? " (stream)" : ""}`} />
        <KV k="Model" v={r.model_requested && r.model_requested !== r.model ? `${r.model_requested} → ${r.model}` : r.model} />
        <KV k="Provider" v={`${r.provider}${r.credential_source ? ` · ${r.credential_source} key` : ""}`} />
        <KV k="Key" v={r.key_prefix} />
        <KV k="Tokens" v={`${r.prompt_tokens} in · ${r.completion_tokens} out · ${r.cached_tokens} cached`} />
        <KV k="Cost" v={`$${Number(r.cost_usd).toFixed(8)}${Number(r.saved_cost_usd) > 0 ? ` (cache saved $${Number(r.saved_cost_usd).toFixed(8)})` : ""}`} />
        <KV k="Latency" v={`${r.latency_ms} ms${r.ttft_ms !== null ? ` · first token ${r.ttft_ms} ms` : ""}`} />
        <KV k="Use case" v={r.use_case ? <span data-testid="use-case">{useCaseLabel(r.use_case)}</span> : ""} />
        <KV k="Difficulty" v={r.difficulty ? `${r.difficulty} of 5 (${DIFFICULTY_WORDS[r.difficulty] ?? ""})` : ""} />
        <KV k="Language" v={r.language} />
        <KV k="Cache" v={r.cache} />
        <KV k="Stream outcome" v={r.outcome} />
        <KV k="Tags" v={Object.entries(r.tags ?? {}).map(([k, v]) => `${k}=${v}`).join(", ")} />
        <KV k="Trace id" v={r.trace_id ? <code data-testid="trace-id">{r.trace_id}</code> : ""} />
        <KV k="Session id" v={r.session_id} />
      </dl>
      <div>
        <h3 className="mb-1 font-medium">Trace</h3>
        {spans === null ? <p className="text-muted-foreground">Loading…</p> : <Waterfall spans={spans} />}
      </div>
      <div>
        <h3 className="mb-1 font-medium">Routes tried</h3>
        {attempts.length === 0 ? <p className="text-muted-foreground">None (answered without calling a provider).</p> : (
          <ol className="list-decimal pl-5">
            {attempts.map((a, i) => { const [p, o] = a.split("="); return (<li key={i}><code>{p}</code> <Tone tone={o === "ok" ? "good" : "bad"}>{o}</Tone></li>); })}
          </ol>
        )}
      </div>
      <div>
        <h3 className="mb-1 font-medium">Bodies</h3>
        {loading && <p className="text-muted-foreground">Loading…</p>}
        {error && <p className="text-[color:var(--destructive-text)]">{error}</p>}
        {data && data.request_body === null && (
          <p className="text-muted-foreground">
            Bodies were not stored for this request. {canSettings ? (<>Turn on body storage in <Link href="/settings" className="link">Settings</Link>.</>) : "An owner or admin can turn on body storage in Settings."}
          </p>
        )}
        {data && data.request_body !== null && (
          <div className="flex flex-col gap-2">
            {data.truncated && <p className="text-[color:var(--warning-text)]">Bodies were cut at 16 KB when stored.</p>}
            <p className="text-muted-foreground">Request</p>
            <pre tabIndex={0} className="max-h-64 overflow-auto rounded-lg border bg-secondary/50 p-3 text-xs">{pretty(data.request_body)}</pre>
            <p className="text-muted-foreground">Response</p>
            <pre tabIndex={0} className="max-h-64 overflow-auto rounded-lg border bg-secondary/50 p-3 text-xs">{pretty(data.response_body) || "(not captured, e.g. streamed responses)"}</pre>
          </div>
        )}
      </div>
    </>
  );
}

/** Feedback on this request (module 3.2b): what the app (API) and teammates said, plus this user's own thumb. */
function FeedbackPanel({ row }: { row: LogRow }) {
  const [state, setState] = useState<{ items: FeedbackItem[]; canRate: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [saving, startSave] = useTransition();
  const load = () => getFeedback(row.request_id).then((r) => {
    if (r.ok) {
      setState({ items: r.items, canRate: r.canRate });
      setNote(r.items.find((i) => i.mine)?.comment ?? "");
    } else setError(r.error);
  });
  useEffect(() => { void load(); }, [row.request_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = state?.items.find((i) => i.mine)?.rating ?? null;
  function rate(r: "up" | "down") {
    const next = (r === "up" && mine === 1) || (r === "down" && mine === -1) ? "none" : r; // pressing your current thumb again removes it
    startSave(async () => {
      const res = await giveFeedback(row.request_id, next, next === "none" ? "" : note);
      if (!res.ok) { setError(res.error); return; }
      setError(null);
      toast.success(res.message ?? "Saved");
      await load();
    });
  }
  return (
    <section aria-labelledby="fb-title" className="flex flex-col gap-2 rounded-lg border p-3" data-testid="feedback-panel">
      <h3 id="fb-title" className="font-medium">Feedback</h3>
      {state === null && !error && <p className="text-muted-foreground">Loading…</p>}
      {state && state.items.length === 0 && <p className="text-muted-foreground">No feedback on this request yet.</p>}
      {state && state.items.length > 0 && (
        <ul className="flex flex-col gap-1" data-testid="feedback-list">
          {state.items.map((i) => (
            <li key={i.id} className="flex flex-wrap items-baseline gap-x-2">
              {i.rating === 1 ? <Tone tone="good">Good</Tone> : i.rating === -1 ? <Tone tone="bad">Bad</Tone> : <Badge variant="secondary">Score {i.score}</Badge>}
              <span className="text-muted-foreground">{i.who}</span>
              {i.comment && <span className="break-words">“{i.comment}”</span>}
            </li>
          ))}
        </ul>
      )}
      {state?.canRate && row.status < 400 && (
        <div className="flex flex-col gap-2 border-t pt-2">
          <TextInput label="Note (optional)" value={note} onChange={setNote} maxLength={2000} placeholder="e.g. wrong category" />
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant={mine === 1 ? "default" : "outline"} size="sm" aria-pressed={mine === 1} disabled={saving} onClick={() => rate("up")}>
              <ThumbsUp aria-hidden /> Good answer
            </Button>
            <Button type="button" variant={mine === -1 ? "default" : "outline"} size="sm" aria-pressed={mine === -1} disabled={saving} onClick={() => rate("down")}>
              <ThumbsDown aria-hidden /> Bad answer
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Press your choice again to remove it. Ratings help compare models later.</p>
        </div>
      )}
      {state?.canRate && row.status >= 400 && <p className="text-muted-foreground">Failed requests cannot be rated.</p>}
      {error && <p role="alert" className="text-[color:var(--destructive-text)]">{error}</p>}
    </section>
  );
}

/** Span waterfall: one row per span, bars positioned on a shared time axis. Hover a row for its attributes. */
function Waterfall({ spans }: { spans: SpanRow[] }) {
  if (spans.length === 0) return <p className="text-muted-foreground">No spans were recorded for this request (traces are sampled, or it predates tracing).</p>;
  const t0 = Math.min(...spans.map((s) => s.start_us));
  const t1 = Math.max(...spans.map((s) => s.start_us + s.duration_us), t0 + 1);
  const total = t1 - t0;
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const depth = (s: SpanRow): number => { let d = 0; let p = byId.get(s.parent_span_id); while (p && d < 5) { d++; p = byId.get(p.parent_span_id); } return d; };
  const fmt = (us: number) => (us >= 1000 ? `${(us / 1000).toFixed(us >= 100_000 ? 0 : 1)} ms` : `${us} µs`);
  const keyAttrs = (s: SpanRow) => ["provider", "outcome", "result", "attempt", "ttft_ms"].filter((k) => s.attrs?.[k]).map((k) => `${k}=${s.attrs[k]}`).join(" ");
  return (
    <div className="flex flex-col gap-1 text-xs" data-testid="waterfall">
      {spans.map((s) => (
        <div key={s.span_id} className="grid grid-cols-[11rem_1fr] items-center gap-2" title={JSON.stringify(s.attrs)} data-testid="span-row">
          <div className="truncate" style={{ paddingLeft: `${depth(s) * 10}px` }}>{s.name}</div>
          <div className="relative h-5 rounded bg-secondary">
            <div
              className={`absolute top-0 h-5 rounded ${s.status === "error" ? "bg-destructive" : "bg-foreground/25"}`}
              style={{ left: `${((s.start_us - t0) / total) * 100}%`, width: `${Math.max((s.duration_us / total) * 100, 0.8)}%` }}
            />
            <span className="absolute left-1 top-0.5 whitespace-nowrap">{fmt(s.duration_us)} {keyAttrs(s)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
