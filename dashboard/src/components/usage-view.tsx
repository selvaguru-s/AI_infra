"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert, Button, Card, Chip, Input, Label, ListBox, Select, Switch, Table, TextField } from "@heroui/react";
import { Term } from "@/components/term";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { BarChart3 } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { createTagBudget, deleteTagBudget, updateTagBudget } from "@/app/(app)/actions";
import { Dialog } from "@/components/dialog";
import { FlashAlert, type Flash } from "@/components/notice";
import type { DayRow, GroupRow, ModelDay, Summary, TagRow, UsageFilters } from "@/lib/usage";

export type KeyName = { id: string; name: string; prefix: string };
export type TagBudgetRow = { id: string; tag_key: string; tag_value: string; monthly_budget_usd: number; spent_usd: string };
type Data = {
  summary: Summary; daily: DayRow[]; dailyByModel: ModelDay[]; byModel: GroupRow[]; byProvider: GroupRow[]; byKey: GroupRow[];
  byTag: { keys: string[]; rows: TagRow[] }; mtd: string;
};

const PALETTE = ["#0072B2", "#E69F00", "#009E73", "#CC79A7", "#56B4E9", "#D55E00"];
const OTHER = "#8a8f98";
// chart tooltips follow the theme (recharts defaults to a white box, which is unreadable in dark mode)
const TIP = { background: "var(--overlay)", border: "1px solid var(--border)", borderRadius: 12, color: "var(--foreground)" } as const;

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
    <Card>
      <Card.Header>
        <Card.Description>{title}</Card.Description>
        <Card.Title className="text-2xl tracking-tight"><span data-testid={`kpi-${id}`} data-value={raw ?? ""}>{value}</span></Card.Title>
      </Card.Header>
      {hint && <Card.Content className="text-xs text-muted">{hint}</Card.Content>}
    </Card>
  );
}

function Pick({ label, value, onChange, items, width = "w-44" }: { label: string; value: string; onChange: (v: string) => void; items: readonly (readonly [string, string])[]; width?: string }) {
  return (
    <Select aria-label={label} selectedKey={value} onSelectionChange={(k) => onChange(String(k))} className={width}>
      <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
      <Select.Popover>
        <ListBox>{items.map(([id, name]) => (<ListBox.Item key={id} id={id} textValue={name}>{name}<ListBox.ItemIndicator /></ListBox.Item>))}</ListBox>
      </Select.Popover>
    </Select>
  );
}

function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <Card.Header><Card.Title>{title}</Card.Title></Card.Header>
      <Card.Content><div className="h-64 w-full text-xs">{children}</div></Card.Content>
    </Card>
  );
}

function GroupTable({ label, firstCol, rows, nameOf, showFailover }: { label: string; firstCol: string; rows: GroupRow[]; nameOf: (r: GroupRow) => string; showFailover?: boolean }) {
  return (
    <Table.Root>
      <Table.ScrollContainer>
        <Table.Content aria-label={label}>
          <Table.Header>
            <Table.Column id="name" isRowHeader>{firstCol}</Table.Column>
            <Table.Column id="req">Requests</Table.Column>
            <Table.Column id="tok">Tokens in / out</Table.Column>
            <Table.Column id="spend">Spend</Table.Column>
            <Table.Column id="avg">Avg / request</Table.Column>
            <Table.Column id="err">Error rate</Table.Column>
            {showFailover && <Table.Column id="fo"><Term k="failover">Failover</Term> rate</Table.Column>}
            <Table.Column id="p50">p50</Table.Column>
            <Table.Column id="p95"><Term k="p95">p95</Term></Table.Column>
            {showFailover && <Table.Column id="ttft"><Term k="ttft">TTFT</Term> p50</Table.Column>}
          </Table.Header>
          <Table.Body renderEmptyState={() => <EmptyState icon={BarChart3} title="No data in this period" hint="Send a request through the gateway, or pick a longer period." />}>
            {rows.map((r) => (
              <Table.Row key={r.name} id={r.name}>
                <Table.Cell>{nameOf(r)}</Table.Cell>
                <Table.Cell>{int(r.requests)}</Table.Cell>
                <Table.Cell>{int(r.promptTokens)} / {int(r.completionTokens)}</Table.Cell>
                <Table.Cell><span data-testid="cell-spend" data-value={r.costUsd}>{usd(r.costUsd)}</span></Table.Cell>
                <Table.Cell>{r.requests > 0 ? usd(Number(r.costUsd) / r.requests) : "—"}</Table.Cell>
                <Table.Cell>{pct(r.errors, r.requests)}</Table.Cell>
                {showFailover && <Table.Cell>{pct(r.failovers, r.requests)}</Table.Cell>}
                <Table.Cell>{ms(r.p50)}</Table.Cell>
                <Table.Cell>{ms(r.p95)}</Table.Cell>
                {showFailover && <Table.Cell>{ms(r.ttftP50)}</Table.Cell>}
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
    </Table.Root>
  );
}

export function UsageView({ filters, data, error, projectName, keyNames, budgets, canManageBudgets, orgId, mtd, projection, generatedAt }: {
  filters: UsageFilters; data: Data | null; error: string | null; projectName: string | null; keyNames: KeyName[]; budgets: TagBudgetRow[];
  canManageBudgets: boolean; orgId: string; mtd: string; projection: { projected: number; low: boolean; elapsedDays: number }; generatedAt: string;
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
          <Switch isSelected={live} onChange={setLive}>
            <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control><Label>Live (30 s)</Label></Switch.Content>
          </Switch>
        </div>
      </div>

      {error && (<Alert status="danger" role="alert"><Alert.Indicator /><Alert.Content><Alert.Title>{error}</Alert.Title></Alert.Content></Alert>)}

      {s && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi id="spend" title="Spend (period)" value={usd(s.costUsd)} raw={s.costUsd} hint={Number(s.savedCostUsd) > 0 ? `Cache saved ${usd(s.savedCostUsd)}` : undefined} />
            <Kpi id="mtd" title="Spend this month" value={usd(mtd)} raw={mtd} />
            <Kpi id="projected" title="Projected month-end" value={usd(projection.projected)} raw={projection.projected} hint={projection.low ? "Low confidence: less than 3 days of the month have passed" : `Based on ${projection.elapsedDays.toFixed(1)} days of this month`} />
            <Kpi id="saved" title="Saved by cache" value={usd(s.savedCostUsd)} raw={s.savedCostUsd} hint={`${int(s.cacheHits)} cache hits`} />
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
                  <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis tickFormatter={(v: number) => usd(v)} stroke="currentColor" width={70} />
                  <Tooltip formatter={(v) => usd(Number(v))} contentStyle={TIP} cursor={{ fill: "var(--default)", opacity: 0.5 }} />
                  <Legend />
                  {models.top.map((m, i) => (<Bar key={m} dataKey={m} stackId="a" fill={PALETTE[i % PALETTE.length]} />))}
                  {models.hasOther && <Bar dataKey="other" stackId="a" fill={OTHER} />}
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>
            <ChartCard title="Requests and errors per day">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data?.daily}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis stroke="currentColor" width={50} />
                  <Tooltip contentStyle={TIP} cursor={{ fill: "var(--default)", opacity: 0.5 }} />
                  <Legend />
                  <Bar dataKey="requests" name="Requests" fill={PALETTE[0]} />
                  <Bar dataKey="errors" name="Errors" fill={PALETTE[5]} />
                </BarChart>
              </ResponsiveContainer>
            </ChartCard>
            <ChartCard title="Tokens per day">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data?.daily}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.3} />
                  <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" />
                  <YAxis stroke="currentColor" width={60} />
                  <Tooltip contentStyle={TIP} cursor={{ fill: "var(--default)", opacity: 0.5 }} />
                  <Legend />
                  <Line type="monotone" dataKey="promptTokens" name="Input" stroke={PALETTE[0]} dot={false} strokeWidth={2} />
                  <Line type="monotone" dataKey="completionTokens" name="Output" stroke={PALETTE[1]} dot={false} strokeWidth={2} />
                </LineChart>
              </ResponsiveContainer>
            </ChartCard>
            <Card>
              <Card.Header>
                <Card.Title>Top customers by spend</Card.Title>
                <Card.Description>Grouped by the tag below (send <code>X-Gateway-Tags: customer=acme</code>).</Card.Description>
              </Card.Header>
              <Card.Content className="flex flex-col gap-3">
                <Pick label="Tag" value={filters.tagKey} onChange={(v) => go({ tagKey: v })} items={(data?.byTag.keys.length ? data.byTag.keys : [filters.tagKey]).map((k) => [k, k] as const)} width="w-56" />
                <Table.Root>
                  <Table.ScrollContainer>
                    <Table.Content aria-label="Top customers">
                      <Table.Header>
                        <Table.Column id="v" isRowHeader>{filters.tagKey}</Table.Column>
                        <Table.Column id="r">Requests</Table.Column>
                        <Table.Column id="t">Tokens in / out</Table.Column>
                        <Table.Column id="c">Spend</Table.Column>
                      </Table.Header>
                      <Table.Body renderEmptyState={() => <span className="p-4 text-muted">No tagged requests in this period.</span>}>
                        {(data?.byTag.rows ?? []).map((r) => (
                          <Table.Row key={r.value} id={r.value}>
                            <Table.Cell>{r.value}</Table.Cell>
                            <Table.Cell>{int(r.requests)}</Table.Cell>
                            <Table.Cell>{int(r.promptTokens)} / {int(r.completionTokens)}</Table.Cell>
                            <Table.Cell><span data-testid="tag-spend" data-tag={r.value} data-value={r.costUsd}>{usd(r.costUsd)}</span></Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table.Content>
                  </Table.ScrollContainer>
                </Table.Root>
              </Card.Content>
            </Card>
          </div>

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">By model</h2>
            <GroupTable label="Usage by model" firstCol="Model" rows={data!.byModel} nameOf={(r) => r.name || "(none)"} />
          </section>
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">By provider</h2>
            <GroupTable label="Usage by provider" firstCol="Provider" rows={data!.byProvider} nameOf={(r) => r.name || "(none: answered from cache or rejected)"} showFailover />
          </section>
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">Top API keys</h2>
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
      <Card.Header>
        <Card.Title>Customer budgets</Card.Title>
        <Card.Description>
          Cap a customer&apos;s spend per month across all your keys: requests carrying their tag get HTTP 402 once the budget is used up. Spend counts calendar months (UTC).
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-4">
        <FlashAlert flash={flash} />
        {canManage && (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => createTagBudget(orgId, key, value, Number(amount)), () => { setValue(""); setAmount(""); });
            }}
          >
            <TextField value={key} onChange={setKey} className="w-40"><Label>Tag</Label><Input placeholder="customer" /></TextField>
            <TextField value={value} onChange={setValue} className="w-56"><Label>Value</Label><Input placeholder="acme" /></TextField>
            <TextField value={amount} onChange={setAmount} className="w-40"><Label>Monthly budget (USD)</Label><Input inputMode="decimal" placeholder="50" /></TextField>
            <Button type="submit" isDisabled={pending || value.trim() === "" || amount.trim() === ""}>Add budget</Button>
          </form>
        )}
        <Table.Root>
          <Table.ScrollContainer>
            <Table.Content aria-label="Customer budgets">
              <Table.Header>
                <Table.Column id="tag" isRowHeader>Tag</Table.Column>
                <Table.Column id="budget">Monthly budget</Table.Column>
                <Table.Column id="spent">Spent this month</Table.Column>
                <Table.Column id="state">Status</Table.Column>
                <Table.Column id="actions"> </Table.Column>
              </Table.Header>
              <Table.Body renderEmptyState={() => <span className="p-4 text-muted">No customer budgets yet.</span>}>
                {budgets.map((b) => {
                  const used = b.monthly_budget_usd > 0 ? Number(b.spent_usd) / b.monthly_budget_usd : Number(b.spent_usd) > 0 ? Infinity : 1;
                  const state = used >= 1 ? ["Over budget", "danger"] : used >= 0.8 ? ["80%+ used", "warning"] : ["OK", "success"];
                  return (
                    <Table.Row key={b.id} id={b.id}>
                      <Table.Cell>{b.tag_key}={b.tag_value}</Table.Cell>
                      <Table.Cell>{usd(b.monthly_budget_usd)}</Table.Cell>
                      <Table.Cell>{usd(b.spent_usd)} ({Number.isFinite(used) ? `${Math.round(used * 100)}%` : "—"})</Table.Cell>
                      <Table.Cell><Chip size="sm" color={state[1] as "danger" | "warning" | "success"}>{state[0]}</Chip></Table.Cell>
                      <Table.Cell>
                        {canManage && (
                          <div className="flex gap-1">
                            <Button size="sm" variant="outline" onPress={() => { setEdit(b); setEditAmount(String(b.monthly_budget_usd)); }}>Edit</Button>
                            <Button size="sm" variant="danger-soft" isDisabled={pending} onPress={() => run(() => deleteTagBudget(b.id))}>Delete</Button>
                          </div>
                        )}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table.Content>
          </Table.ScrollContainer>
        </Table.Root>
      </Card.Content>

      <Dialog
        isOpen={edit !== null}
        onClose={() => setEdit(null)}
        title={`Budget for ${edit?.tag_key}=${edit?.tag_value}`}
        footer={<><Button variant="ghost" onPress={() => setEdit(null)}>Cancel</Button><Button isDisabled={pending} onPress={() => edit && run(() => updateTagBudget(edit.id, Number(editAmount)), () => setEdit(null))}>Save</Button></>}
      >
        <TextField value={editAmount} onChange={setEditAmount}><Label>Monthly budget (USD)</Label><Input inputMode="decimal" /></TextField>
      </Dialog>
    </Card>
  );
}
