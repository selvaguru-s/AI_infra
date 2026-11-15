"use client";

import { useState, useTransition } from "react";
import { Button, Card, Chip, Input, Label, ListBox, Select, Switch, Table, Tabs, TextField } from "@heroui/react";
import { createChannel, deleteChannel, deleteRule, saveRule, toggleChannel, toggleRule, type RuleInput } from "@/app/(app)/actions";
import { Dialog } from "@/components/dialog";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { Bell, BellRing, Webhook } from "lucide-react";

export type AlertRow = { id: string; rule_id: string; type: string; severity: string; title: string; details: Record<string, unknown>; fired_at: string; resolved_at: string | null };
export type RuleRow = { id: string; name: string; type: RuleInput["type"]; params: Record<string, unknown>; channel_ids: string[]; enabled: boolean; project_id: string | null };
export type ChannelRow = { id: string; type: string; name: string; target: string; secret: string; enabled: boolean };

const TYPES: readonly (readonly [string, string])[] = [["budget", "Budget thresholds"], ["spend_anomaly", "Spend anomaly"], ["error_rate", "Error rate"], ["latency", "Latency p95"], ["provider_outage", "Provider outage"]];
const TYPE_NAME = Object.fromEntries(TYPES) as Record<string, string>;
const SEV: Record<string, "danger" | "warning" | "default"> = { critical: "danger", warning: "warning", info: "default" };

function summary(r: RuleRow): string {
  const p = r.params as Record<string, number | number[] | string>;
  const m = p.model ? ` · model ${p.model}` : "";
  if (r.type === "budget") return `at ${(p.thresholds as number[]).join("%, ")}% of a budget`;
  if (r.type === "spend_anomaly") return `hourly spend > ${p.multiplier}x the 7-day average (min $${p.min_hourly_usd}/h)${m}`;
  if (r.type === "provider_outage") return `${p.provider ? p.provider : "any provider"} reaches ${p.min_status ?? "outage"} on the public status page`;
  if (r.type === "error_rate") return `server errors > ${p.threshold_pct}% over ${p.window_minutes} min (min ${p.min_requests} requests)${m}`;
  return `p95 latency > ${p.p95_ms} ms over ${p.window_minutes} min (min ${p.min_requests} requests)${m}`;
}

const empty = (): RuleInput => ({ name: "", type: "error_rate", projectId: "", channelIds: [], enabled: true, thresholds: "50, 80, 100", multiplier: "3", minHourlyUsd: "0.5", thresholdPct: "5", p95Ms: "10000", windowMinutes: "5", minRequests: "20", model: "", minStatus: "outage", provider: "" });
const fromRule = (r: RuleRow): RuleInput => {
  const p = r.params as Record<string, number | number[] | string>;
  return { ...empty(), name: r.name, type: r.type, projectId: r.project_id ?? "", channelIds: r.channel_ids, enabled: r.enabled, model: String(p.model ?? ""), minStatus: String(p.min_status ?? "outage"), provider: String(p.provider ?? ""),
    thresholds: Array.isArray(p.thresholds) ? p.thresholds.join(", ") : "50, 80, 100", multiplier: String(p.multiplier ?? 3), minHourlyUsd: String(p.min_hourly_usd ?? 0.5),
    thresholdPct: String(p.threshold_pct ?? 5), p95Ms: String(p.p95_ms ?? 10000), windowMinutes: String(p.window_minutes ?? 5), minRequests: String(p.min_requests ?? 20) };
};

function Field({ label, value, onChange, placeholder, className }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; className?: string }) {
  return (<TextField value={value} onChange={onChange} className={className}><Label>{label}</Label><Input placeholder={placeholder} /></TextField>);
}

export function AlertsView({ orgId, alerts, rules, channels, projects, canManage }: { orgId: string; alerts: AlertRow[]; rules: RuleRow[]; channels: ChannelRow[]; projects: { id: string; name: string }[]; canManage: boolean }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [alertOpen, setAlertOpen] = useState<AlertRow | null>(null);
  const [ruleDlg, setRuleDlg] = useState<{ id: string | null; input: RuleInput } | null>(null);
  const [ruleErr, setRuleErr] = useState<string | null>(null);
  const [secretDlg, setSecretDlg] = useState<ChannelRow | null>(null);
  const [chType, setChType] = useState("webhook");
  const [chName, setChName] = useState("");
  const [chTarget, setChTarget] = useState("");
  const firing = alerts.filter((a) => !a.resolved_at).length;
  const ruleName = (id: string) => rules.find((r) => r.id === id)?.name ?? "(deleted rule)";

  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void) =>
    start(async () => {
      const r = await fn();
      setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
      if (r.ok) after?.();
    });

  const set = (patch: Partial<RuleInput>) => ruleDlg && setRuleDlg({ ...ruleDlg, input: { ...ruleDlg.input, ...patch } });

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <PageHeader title="Alerts" description={`${firing > 0 ? `${firing} alert${firing === 1 ? " is" : "s are"} firing now.` : "Nothing is firing."} Rules are checked every minute.`} />
      <FlashAlert flash={flash} />
      <Tabs>
        <Tabs.ListContainer>
          <Tabs.List aria-label="Alerts sections">
            <Tabs.Tab id="alerts">Alerts{firing > 0 ? ` (${firing})` : ""}<Tabs.Indicator /></Tabs.Tab>
            <Tabs.Tab id="rules">Rules<Tabs.Indicator /></Tabs.Tab>
            {canManage && <Tabs.Tab id="channels">Channels<Tabs.Indicator /></Tabs.Tab>}
          </Tabs.List>
        </Tabs.ListContainer>

        <Tabs.Panel id="alerts" className="pt-4">
          <Table.Root>
            <Table.ScrollContainer>
              <Table.Content aria-label="Alert history">
                <Table.Header>
                  <Table.Column id="fired" isRowHeader>Fired (UTC)</Table.Column>
                  <Table.Column id="state">State</Table.Column>
                  <Table.Column id="sev">Severity</Table.Column>
                  <Table.Column id="type">Type</Table.Column>
                  <Table.Column id="title">What happened</Table.Column>
                  <Table.Column id="res">Resolved (UTC)</Table.Column>
                </Table.Header>
                <Table.Body renderEmptyState={() => <EmptyState icon={BellRing} title="No alerts yet" hint="When a rule fires it will be listed here, and sent to your channels." />}>
                  {alerts.map((a) => (
                    <Table.Row key={a.id} id={a.id} onAction={() => setAlertOpen(a)}>
                      <Table.Cell className="whitespace-nowrap">{a.fired_at.slice(0, 19).replace("T", " ")}</Table.Cell>
                      <Table.Cell><Chip size="sm" color={a.resolved_at ? "success" : "danger"}>{a.resolved_at ? "Resolved" : "Firing"}</Chip></Table.Cell>
                      <Table.Cell><Chip size="sm" color={SEV[a.severity] ?? "default"}>{a.severity}</Chip></Table.Cell>
                      <Table.Cell>{TYPE_NAME[a.type] ?? a.type}</Table.Cell>
                      <Table.Cell>{a.title}</Table.Cell>
                      <Table.Cell className="whitespace-nowrap">{a.resolved_at ? a.resolved_at.slice(0, 19).replace("T", " ") : ""}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table.Root>
        </Tabs.Panel>

        <Tabs.Panel id="rules" className="flex flex-col gap-3 pt-4">
          {canManage && (
            <div><Button onPress={() => { setRuleErr(null); setRuleDlg({ id: null, input: empty() }); }}>New rule</Button></div>
          )}
          <Table.Root>
            <Table.ScrollContainer>
              <Table.Content aria-label="Alert rules">
                <Table.Header>
                  <Table.Column id="name" isRowHeader>Rule</Table.Column>
                  <Table.Column id="cond">Condition</Table.Column>
                  <Table.Column id="scope">Scope</Table.Column>
                  <Table.Column id="ch">Notifies</Table.Column>
                  <Table.Column id="on">Enabled</Table.Column>
                  <Table.Column id="actions"> </Table.Column>
                </Table.Header>
                <Table.Body renderEmptyState={() => <EmptyState icon={Bell} title="No rules" hint="Add a rule to be told about spending jumps, errors, slow answers or provider outages." />}>
                  {rules.map((r) => (
                    <Table.Row key={r.id} id={r.id}>
                      <Table.Cell>{r.name}<div className="text-xs text-muted">{TYPE_NAME[r.type]}</div></Table.Cell>
                      <Table.Cell className="text-sm">{summary(r)}</Table.Cell>
                      <Table.Cell>{r.project_id ? projects.find((p) => p.id === r.project_id)?.name ?? "one project" : "Whole organization"}</Table.Cell>
                      <Table.Cell>{r.channel_ids.length === 0 ? <span className="text-muted">Dashboard only</span> : `${r.channel_ids.length} channel${r.channel_ids.length === 1 ? "" : "s"}`}</Table.Cell>
                      <Table.Cell>
                        <Switch isSelected={r.enabled} isDisabled={!canManage || pending} onChange={(v) => run(() => toggleRule(r.id, v))}>
                          <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control><Label className="sr-only">{`Enable ${r.name}`}</Label></Switch.Content>
                        </Switch>
                      </Table.Cell>
                      <Table.Cell>
                        {canManage && (
                          <div className="flex gap-1">
                            <Button size="sm" variant="outline" onPress={() => { setRuleErr(null); setRuleDlg({ id: r.id, input: fromRule(r) }); }}>Edit</Button>
                            <Button size="sm" variant="danger-soft" isDisabled={pending} onPress={() => run(() => deleteRule(r.id))}>Delete</Button>
                          </div>
                        )}
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Content>
            </Table.ScrollContainer>
          </Table.Root>
        </Tabs.Panel>

        {canManage && (
          <Tabs.Panel id="channels" className="flex flex-col gap-3 pt-4">
            <Card>
              <Card.Header>
                <Card.Title>Add a channel</Card.Title>
                <Card.Description>Webhooks are signed: header <code>X-Gateway-Signature: sha256=HMAC(secret, timestamp + &quot;.&quot; + body)</code> with <code>X-Gateway-Timestamp</code>. Slack uses an incoming-webhook URL.</Card.Description>
              </Card.Header>
              <Card.Content>
                <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); run(() => createChannel(orgId, chType, chName, chTarget), () => { setChName(""); setChTarget(""); }); }}>
                  <Select aria-label="Channel type" selectedKey={chType} onSelectionChange={(k) => setChType(String(k))} className="w-40">
                    <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                    <Select.Popover><ListBox>{[["webhook", "Webhook"], ["slack", "Slack"], ["email", "Email"]].map(([id, n]) => (<ListBox.Item key={id} id={id} textValue={n}>{n}<ListBox.ItemIndicator /></ListBox.Item>))}</ListBox></Select.Popover>
                  </Select>
                  <Field label="Name" value={chName} onChange={setChName} placeholder="On-call" className="w-48" />
                  <Field label={chType === "email" ? "Email address" : "URL"} value={chTarget} onChange={setChTarget} placeholder={chType === "email" ? "oncall@company.com" : "https://..."} className="w-96" />
                  <Button type="submit" isDisabled={pending || !chName.trim() || !chTarget.trim()}>Add channel</Button>
                </form>
              </Card.Content>
            </Card>
            <Table.Root>
              <Table.ScrollContainer>
                <Table.Content aria-label="Notification channels">
                  <Table.Header>
                    <Table.Column id="name" isRowHeader>Name</Table.Column>
                    <Table.Column id="type">Type</Table.Column>
                    <Table.Column id="target">Target</Table.Column>
                    <Table.Column id="on">Enabled</Table.Column>
                    <Table.Column id="actions"> </Table.Column>
                  </Table.Header>
                  <Table.Body renderEmptyState={() => <EmptyState icon={Webhook} title="No channels yet" hint="Alerts still show up on this page. Add a webhook or email to be notified elsewhere." />}>
                    {channels.map((c) => (
                      <Table.Row key={c.id} id={c.id}>
                        <Table.Cell>{c.name}</Table.Cell>
                        <Table.Cell>{c.type}</Table.Cell>
                        <Table.Cell className="max-w-xs truncate">{c.type === "email" ? c.target : c.target.replace(/^(https?:\/\/[^/]+\/).*/, "$1…")}</Table.Cell>
                        <Table.Cell>
                          <Switch isSelected={c.enabled} isDisabled={pending} onChange={(v) => run(() => toggleChannel(c.id, v))}>
                            <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control><Label className="sr-only">{`Enable ${c.name}`}</Label></Switch.Content>
                          </Switch>
                        </Table.Cell>
                        <Table.Cell>
                          <div className="flex gap-1">
                            {c.type === "webhook" && <Button size="sm" variant="outline" onPress={() => setSecretDlg(c)}>Signing secret</Button>}
                            <Button size="sm" variant="danger-soft" isDisabled={pending} onPress={() => run(() => deleteChannel(c.id))}>Delete</Button>
                          </div>
                        </Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table.Root>
          </Tabs.Panel>
        )}
      </Tabs>

      <Dialog isOpen={alertOpen !== null} onClose={() => setAlertOpen(null)} title={alertOpen?.title ?? ""} footer={<Button onPress={() => setAlertOpen(null)}>Close</Button>}>
        {alertOpen && (
          <div className="flex flex-col gap-2 text-sm">
            <p>Rule: <strong>{ruleName(alertOpen.rule_id)}</strong> · {alertOpen.resolved_at ? "resolved" : "firing"}</p>
            <pre tabIndex={0} className="max-h-72 overflow-auto rounded-lg bg-default p-3 text-xs">{JSON.stringify(alertOpen.details, null, 2)}</pre>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={secretDlg !== null} onClose={() => setSecretDlg(null)} title={`Signing secret for ${secretDlg?.name ?? ""}`} footer={<Button onPress={() => setSecretDlg(null)}>Close</Button>}>
        <div className="flex flex-col gap-2 text-sm">
          <p>Verify each delivery by recomputing <code>sha256=HMAC_SHA256(secret, timestamp + &quot;.&quot; + raw body)</code> and comparing it to <code>X-Gateway-Signature</code>. Reject old timestamps.</p>
          <Input aria-label="Signing secret" readOnly value={secretDlg?.secret ?? ""} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        </div>
      </Dialog>

      <Dialog
        isOpen={ruleDlg !== null}
        onClose={() => setRuleDlg(null)}
        title={ruleDlg?.id ? "Edit rule" : "New rule"}
        footer={<><Button variant="ghost" onPress={() => setRuleDlg(null)}>Cancel</Button>
          <Button isDisabled={pending} onPress={() => ruleDlg && start(async () => {
            const r = await saveRule(orgId, ruleDlg.id, ruleDlg.input);
            if (r.ok) { setRuleDlg(null); setFlash({ kind: "success", text: r.message ?? "Saved." }); } else setRuleErr(r.error);
          })}>Save rule</Button></>}
      >
        {ruleDlg && (
          <div className="flex flex-col gap-3">
            {ruleErr && <FlashAlert flash={{ kind: "danger", text: ruleErr }} />}
            <Field label="Name" value={ruleDlg.input.name} onChange={(v) => set({ name: v })} />
            {ruleDlg.id === null && (
              <Select aria-label="Rule type" selectedKey={ruleDlg.input.type} onSelectionChange={(k) => set({ type: String(k) as RuleInput["type"] })}>
                <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                <Select.Popover><ListBox>{TYPES.map(([id, n]) => (<ListBox.Item key={id} id={id} textValue={n}>{n}<ListBox.ItemIndicator /></ListBox.Item>))}</ListBox></Select.Popover>
              </Select>
            )}
            {ruleDlg.input.type === "budget" && <Field label="Notify at (% of a budget, comma separated)" value={ruleDlg.input.thresholds} onChange={(v) => set({ thresholds: v })} />}
            {ruleDlg.input.type === "spend_anomaly" && (<><Field label="Fire above this multiple of the usual hourly spend" value={ruleDlg.input.multiplier} onChange={(v) => set({ multiplier: v })} /><Field label="Ignore hourly spend below (USD)" value={ruleDlg.input.minHourlyUsd} onChange={(v) => set({ minHourlyUsd: v })} /></>)}
            {ruleDlg.input.type === "error_rate" && (<><Field label="Server-error rate above (%)" value={ruleDlg.input.thresholdPct} onChange={(v) => set({ thresholdPct: v })} /><Field label="Over the last (minutes)" value={ruleDlg.input.windowMinutes} onChange={(v) => set({ windowMinutes: v })} /><Field label="Only with at least this many requests" value={ruleDlg.input.minRequests} onChange={(v) => set({ minRequests: v })} /></>)}
            {ruleDlg.input.type === "latency" && (<><Field label="p95 latency above (ms)" value={ruleDlg.input.p95Ms} onChange={(v) => set({ p95Ms: v })} /><Field label="Over the last (minutes)" value={ruleDlg.input.windowMinutes} onChange={(v) => set({ windowMinutes: v })} /><Field label="Only with at least this many requests" value={ruleDlg.input.minRequests} onChange={(v) => set({ minRequests: v })} /></>)}
            {ruleDlg.input.type === "provider_outage" && (
              <>
                <Select aria-label="Alert when" selectedKey={ruleDlg.input.minStatus} onSelectionChange={(k) => set({ minStatus: String(k) })}>
                  <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                  <Select.Popover><ListBox>{[["outage", "A provider is in outage"], ["degraded", "A provider is degraded or in outage"]].map(([id, n]) => (<ListBox.Item key={id} id={id} textValue={n}>{n}<ListBox.ItemIndicator /></ListBox.Item>))}</ListBox></Select.Popover>
                </Select>
                <Field label="Only this provider (optional)" value={ruleDlg.input.provider} onChange={(v) => set({ provider: v })} placeholder="openai" />
              </>
            )}
            {ruleDlg.input.type !== "budget" && ruleDlg.input.type !== "provider_outage" && <Field label="Only this model (optional)" value={ruleDlg.input.model} onChange={(v) => set({ model: v })} placeholder="gpt-5-mini" />}
            <Select aria-label="Scope" selectedKey={ruleDlg.input.projectId || "_org"} onSelectionChange={(k) => set({ projectId: String(k) === "_org" ? "" : String(k) })}>
              <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
              <Select.Popover><ListBox>{[["_org", "Whole organization"], ...projects.map((p) => [p.id, `Project: ${p.name}`])].map(([id, n]) => (<ListBox.Item key={id} id={id} textValue={n}>{n}<ListBox.ItemIndicator /></ListBox.Item>))}</ListBox></Select.Popover>
            </Select>
            <Select selectionMode="multiple" placeholder="Dashboard only" value={ruleDlg.input.channelIds} onChange={(v) => set({ channelIds: (Array.isArray(v) ? v : []).map(String) })}>
              <Label>Notify these channels</Label>
              <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
              <Select.Popover><ListBox selectionMode="multiple">{channels.map((c) => (<ListBox.Item key={c.id} id={c.id} textValue={c.name}>{c.name} <span className="text-muted">({c.type})</span><ListBox.ItemIndicator /></ListBox.Item>))}</ListBox></Select.Popover>
            </Select>
          </div>
        )}
      </Dialog>
    </div>
  );
}
