"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert, Button, Chip, Drawer, Input, Label, ListBox, Select, Table, TextField } from "@heroui/react";
import { ListFilter, ScrollText } from "lucide-react";
import { getLogDetail, getTrace } from "@/app/(app)/actions";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import type { LogDetail, LogFilters, LogRow, SpanRow } from "@/lib/logs";

type Options = { models: string[]; keys: string[]; providers: string[] };

const RANGES = [["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["custom", "Custom range"]] as const;
const STATUSES = [["", "Any status"], ["ok", "Success"], ["client", "Client error (4xx)"], ["server", "Server error (5xx)"], ["budget", "Over budget (402)"], ["ratelimit", "Rate limited (429)"]] as const;
const CACHES = [["", "Any cache"], ["hit", "Cache hit"], ["miss", "Cache miss"], ["bypass", "Cache bypass"]] as const;

function statusColor(s: number): "success" | "warning" | "danger" {
  return s < 400 ? "success" : s < 500 ? "warning" : "danger";
}

function Pick({ label, value, onChange, items, width = "w-44" }: { label: string; value: string; onChange: (v: string) => void; items: readonly (readonly [string, string])[]; width?: string }) {
  return (
    <Select aria-label={label} selectedKey={value} onSelectionChange={(k) => onChange(String(k))} className={width}>
      <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
      <Select.Popover>
        <ListBox>
          {items.map(([id, name]) => (<ListBox.Item key={id || "_any"} id={id} textValue={name}>{name}<ListBox.ItemIndicator /></ListBox.Item>))}
        </ListBox>
      </Select.Popover>
    </Select>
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
    session: filters.session ?? "", trace: filters.trace ?? "",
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
        actions={<Button variant="outline" onPress={() => { window.location.href = `/logs/export?${query()}`; }}>Export CSV</Button>}
      />

      {/* on small screens the many filters fold away behind one button */}
      <Button variant="secondary" className="self-start md:hidden" aria-expanded={filtersOpen} onPress={() => setFiltersOpen(!filtersOpen)}>
        <ListFilter size={16} aria-hidden />{filtersOpen ? "Hide filters" : "Filters"}
      </Button>
      <div className={`${filtersOpen ? "flex" : "hidden md:flex"} flex-wrap items-end gap-2`}>
        <Pick label="Time range" value={f.range} onChange={(v) => set({ range: v as typeof f.range })} items={RANGES} />
        {f.range === "custom" && (
          <>
            <TextField type="date" value={f.from} onChange={(v) => set({ from: v })}><Label>From</Label><Input /></TextField>
            <TextField type="date" value={f.to} onChange={(v) => set({ to: v })}><Label>To</Label><Input /></TextField>
          </>
        )}
        <Pick label="Scope" value={f.scope} onChange={(v) => set({ scope: v as typeof f.scope })} items={[["project", "This project"], ["org", "All projects"]]} width="w-40" />
        <Pick label="Model" value={f.model} onChange={(v) => set({ model: v })} items={optionItems(options.models, f.model, "Any model")} />
        <Pick label="Key" value={f.key} onChange={(v) => set({ key: v })} items={optionItems(options.keys, f.key, "Any key")} />
        <Pick label="Provider" value={f.provider} onChange={(v) => set({ provider: v })} items={optionItems(options.providers, f.provider, "Any provider")} />
        <Pick label="Status" value={f.status} onChange={(v) => set({ status: v as typeof f.status })} items={STATUSES} width="w-52" />
        <Pick label="Cache" value={f.cache} onChange={(v) => set({ cache: v as typeof f.cache })} items={CACHES} width="w-40" />
        <TextField value={f.tag} onChange={(v) => set({ tag: v })} className="w-48"><Label>Tag</Label><Input placeholder="customer=acme" /></TextField>
        <TextField value={f.session} onChange={(v) => set({ session: v })} className="w-44"><Label>Session id</Label><Input placeholder="agent-run-42" /></TextField>
        <TextField value={f.trace} onChange={(v) => set({ trace: v })} className="w-56"><Label>Trace id</Label><Input placeholder="trace id" /></TextField>
        <TextField value={f.minCost} onChange={(v) => set({ minCost: v })} className="w-36"><Label>Cost ≥ (USD)</Label><Input placeholder="0.01" /></TextField>
        <Button onPress={apply}>Apply</Button>
        <Button variant="ghost" onPress={reset}>Reset</Button>
      </div>

      {error && (
        <Alert status="danger" role="alert"><Alert.Indicator /><Alert.Content><Alert.Title>{error}</Alert.Title></Alert.Content></Alert>
      )}

      <Table.Root>
        <Table.ScrollContainer>
          <Table.Content aria-label="Request log">
            <Table.Header>
              <Table.Column id="time" isRowHeader>Time (UTC)</Table.Column>
              <Table.Column id="status">Status</Table.Column>
              <Table.Column id="model">Model</Table.Column>
              <Table.Column id="provider">Route</Table.Column>
              <Table.Column id="key">Key</Table.Column>
              <Table.Column id="tags">Tags</Table.Column>
              <Table.Column id="in">In</Table.Column>
              <Table.Column id="out">Out</Table.Column>
              <Table.Column id="cost">Cost (USD)</Table.Column>
              <Table.Column id="latency">Latency</Table.Column>
              <Table.Column id="ttft">TTFT</Table.Column>
              <Table.Column id="failovers">Failovers</Table.Column>
            </Table.Header>
            <Table.Body renderEmptyState={() => <EmptyState icon={ScrollText} title="No requests match these filters." hint="Widen the time range or reset the filters. Requests appear here a few seconds after they are made." />}>
              {rows.map((r) => (
                <Table.Row key={r.request_id} id={r.request_id} onAction={() => open(r)}>
                  <Table.Cell className="whitespace-nowrap">{r.created_at.replace(/\.\d+$/, "")}</Table.Cell>
                  <Table.Cell><Chip size="sm" color={statusColor(r.status)}>{r.status}</Chip>{r.cache === "hit" && <Chip size="sm" className="ml-1">cache</Chip>}</Table.Cell>
                  <Table.Cell>{r.model || r.model_requested}</Table.Cell>
                  <Table.Cell>{r.provider}{r.credential_source === "byok" ? " (BYOK)" : ""}</Table.Cell>
                  <Table.Cell><code>{r.key_prefix}</code></Table.Cell>
                  <Table.Cell>
                    <div className="flex flex-wrap gap-1">{Object.entries(r.tags ?? {}).map(([k, v]) => (<Chip key={k} size="sm">{k}={v}</Chip>))}</div>
                  </Table.Cell>
                  <Table.Cell>{r.prompt_tokens}</Table.Cell>
                  <Table.Cell>{r.completion_tokens}</Table.Cell>
                  <Table.Cell>{Number(r.cost_usd).toFixed(6)}</Table.Cell>
                  <Table.Cell>{r.latency_ms} ms</Table.Cell>
                  <Table.Cell>{r.ttft_ms ?? ""}</Table.Cell>
                  <Table.Cell>{Math.max(r.attempts - 1, 0)}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table.Root>

      <div className="flex items-center justify-between text-sm text-muted">
        <span>{rows.length} row{rows.length === 1 ? "" : "s"} on this page · click a row for details</span>
        <div className="flex gap-2">
          {!isFirstPage && <Button size="sm" variant="outline" onPress={() => router.push(`/logs${baseQuery ? `?${baseQuery}` : ""}`)}>Newest</Button>}
          {next && <Button size="sm" variant="outline" onPress={() => router.push(`/logs?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(baseQuery)), before: next })}`)}>Older →</Button>}
        </div>
      </div>

      <Drawer isOpen={detail !== null} onOpenChange={(o) => !o && setDetail(null)}>
        <Drawer.Backdrop>
          <Drawer.Content placement="right">
            <Drawer.Dialog className="w-[min(640px,100vw)]">
              <Drawer.Header>
                <Drawer.Heading className="break-all pr-8">Request {detail?.row.request_id}</Drawer.Heading>
              </Drawer.Header>
              <Drawer.Body className="flex flex-col gap-4 overflow-y-auto text-sm">
                {detail && <DetailBody row={detail.row} data={detail.data} error={detail.error} spans={detail.spans} loading={pending} canSettings={canSettings} />}
              </Drawer.Body>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer>
    </div>
  );
}

function KV({ k, v }: { k: string; v: React.ReactNode }) {
  return (<><dt className="text-muted">{k}</dt><dd className="break-all">{v === "" || v === null ? "—" : v}</dd></>);
}

function DetailBody({ row: r, data, error, spans, loading, canSettings }: { row: LogRow; data: LogDetail | null; error: string | null; spans: SpanRow[] | null; loading: boolean; canSettings: boolean }) {
  const attempts = r.route_trail ? r.route_trail.split(",") : [];
  return (
    <>
      <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1">
        <KV k="Time (UTC)" v={r.created_at} />
        <KV k="Status" v={<Chip size="sm" color={statusColor(r.status)}>{r.status}</Chip>} />
        <KV k="Error code" v={r.error_code} />
        <KV k="API" v={`${r.api}${r.stream ? " (stream)" : ""}`} />
        <KV k="Model" v={r.model_requested && r.model_requested !== r.model ? `${r.model_requested} → ${r.model}` : r.model} />
        <KV k="Provider" v={`${r.provider}${r.credential_source ? ` · ${r.credential_source} key` : ""}`} />
        <KV k="Key" v={r.key_prefix} />
        <KV k="Tokens" v={`${r.prompt_tokens} in · ${r.completion_tokens} out · ${r.cached_tokens} cached`} />
        <KV k="Cost" v={`$${Number(r.cost_usd).toFixed(8)}${Number(r.saved_cost_usd) > 0 ? ` (cache saved $${Number(r.saved_cost_usd).toFixed(8)})` : ""}`} />
        <KV k="Latency" v={`${r.latency_ms} ms${r.ttft_ms !== null ? ` · first token ${r.ttft_ms} ms` : ""}`} />
        <KV k="Cache" v={r.cache} />
        <KV k="Stream outcome" v={r.outcome} />
        <KV k="Tags" v={Object.entries(r.tags ?? {}).map(([k, v]) => `${k}=${v}`).join(", ")} />
        <KV k="Trace id" v={r.trace_id ? <code data-testid="trace-id">{r.trace_id}</code> : ""} />
        <KV k="Session id" v={r.session_id} />
      </dl>
      <div>
        <h3 className="mb-1 font-medium">Trace</h3>
        {spans === null ? <p className="text-muted">Loading…</p> : <Waterfall spans={spans} />}
      </div>
      <div>
        <h3 className="mb-1 font-medium">Routes tried</h3>
        {attempts.length === 0 ? <p className="text-muted">None (answered without calling a provider).</p> : (
          <ol className="list-decimal pl-5">
            {attempts.map((a, i) => { const [p, o] = a.split("="); return (<li key={i}><code>{p}</code> — <Chip size="sm" color={o === "ok" ? "success" : "danger"}>{o}</Chip></li>); })}
          </ol>
        )}
      </div>
      <div>
        <h3 className="mb-1 font-medium">Bodies</h3>
        {loading && <p className="text-muted">Loading…</p>}
        {error && <p className="text-danger">{error}</p>}
        {data && data.request_body === null && (
          <p className="text-muted">
            Bodies were not stored for this request. {canSettings ? (<>Turn on body storage in <Link href="/settings" className="text-accent hover:underline">Settings</Link>.</>) : "An owner or admin can turn on body storage in Settings."}
          </p>
        )}
        {data && data.request_body !== null && (
          <div className="flex flex-col gap-2">
            {data.truncated && <p className="text-warning">Bodies were cut at 16 KB when stored.</p>}
            <p className="text-muted">Request</p>
            <pre tabIndex={0} className="max-h-64 overflow-auto rounded-lg bg-default p-3 text-xs">{pretty(data.request_body)}</pre>
            <p className="text-muted">Response</p>
            <pre tabIndex={0} className="max-h-64 overflow-auto rounded-lg bg-default p-3 text-xs">{pretty(data.response_body) || "(not captured, e.g. streamed responses)"}</pre>
          </div>
        )}
      </div>
    </>
  );
}

/** Span waterfall: one row per span, bars positioned on a shared time axis. Hover a row for its attributes. */
function Waterfall({ spans }: { spans: SpanRow[] }) {
  if (spans.length === 0) return <p className="text-muted">No spans were recorded for this request (traces are sampled, or it predates tracing).</p>;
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
          <div className="relative h-5 rounded bg-default">
            <div
              className={`absolute top-0 h-5 rounded ${s.status === "error" ? "bg-danger" : "bg-accent"}`}
              style={{ left: `${((s.start_us - t0) / total) * 100}%`, width: `${Math.max((s.duration_us / total) * 100, 0.8)}%` }}
            />
            <span className="absolute left-1 top-0.5 whitespace-nowrap">{fmt(s.duration_us)} {keyAttrs(s)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
