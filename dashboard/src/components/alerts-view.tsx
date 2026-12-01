"use client";

import { useState, useTransition } from "react";
import { createChannel, deleteChannel, deleteRule, saveRule, toggleChannel, toggleRule, type RuleInput } from "@/app/(app)/actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { Bell, BellRing, Check, ChevronsUpDown, Webhook } from "lucide-react";
import { SimpleSelect, TableFrame, TextInput, Tone } from "@gateway/ui/components/form";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Command, CommandEmpty, CommandGroup, CommandItem, CommandList } from "@/components/ui/command";
import { Input } from "@gateway/ui/components/ui/input";
import { Label } from "@gateway/ui/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@gateway/ui/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@gateway/ui/components/ui/tabs";

export type AlertRow = { id: string; rule_id: string; type: string; severity: string; title: string; details: Record<string, unknown>; fired_at: string; resolved_at: string | null };
export type RuleRow = { id: string; name: string; type: RuleInput["type"]; params: Record<string, unknown>; channel_ids: string[]; enabled: boolean; project_id: string | null };
export type ChannelRow = { id: string; type: string; name: string; target: string; secret: string; enabled: boolean };

const TYPES: readonly (readonly [string, string])[] = [["budget", "Budget thresholds"], ["spend_anomaly", "Spend anomaly"], ["error_rate", "Error rate"], ["latency", "Latency p95"], ["provider_outage", "Provider outage"], ["quality_drop", "Quality drop"], ["security_spike", "Security spike"], ["security_unchecked", "Security checks not running"]];
const TYPE_NAME = Object.fromEntries(TYPES) as Record<string, string>;
const SEV: Record<string, "bad" | "warn" | "neutral"> = { critical: "bad", warning: "warn", info: "neutral" };

function summary(r: RuleRow): string {
  const p = r.params as Record<string, number | number[] | string>;
  const m = p.model ? ` · model ${p.model}` : "";
  if (r.type === "budget") return `at ${(p.thresholds as number[]).join("%, ")}% of a budget`;
  if (r.type === "spend_anomaly") return `hourly spend > ${p.multiplier}x the 7-day average (min $${p.min_hourly_usd}/h)${m}`;
  if (r.type === "provider_outage") return `${p.provider ? p.provider : "any provider"} reaches ${p.min_status ?? "outage"} on the public status page`;
  if (r.type === "quality_drop") return `average judge score down by more than ${p.drop} (last ${p.window_days} days vs the ${p.window_days} before; at least ${p.min_scores} scores each)${m}`;
  if (r.type === "security_spike") return `refused requests > ${p.multiplier}x the usual for this time of day over ${p.window_minutes} min (at least ${p.min_blocked} refused)`;
  if (r.type === "security_unchecked") return `more than ${p.max_unchecked_pct}% of the requests that needed a model security check could not be checked, over ${p.window_minutes} min (at least ${p.min_requests} requests)`;
  if (r.type === "error_rate") return `server errors > ${p.threshold_pct}% over ${p.window_minutes} min (min ${p.min_requests} requests)${m}`;
  return `p95 latency > ${p.p95_ms} ms over ${p.window_minutes} min (min ${p.min_requests} requests)${m}`;
}

const empty = (): RuleInput => ({ name: "", type: "error_rate", projectId: "", channelIds: [], enabled: true, thresholds: "50, 80, 100", multiplier: "3", minHourlyUsd: "0.5", thresholdPct: "5", p95Ms: "10000", windowMinutes: "5", minRequests: "20", model: "", minStatus: "outage", provider: "", qDrop: "0.05", qDays: "7", qMin: "30", sMult: "5", sMin: "10", sWindow: "60", uPct: "10", uWindow: "15", uMin: "10" });
const fromRule = (r: RuleRow): RuleInput => {
  const p = r.params as Record<string, number | number[] | string>;
  return { ...empty(), name: r.name, type: r.type, projectId: r.project_id ?? "", channelIds: r.channel_ids, enabled: r.enabled, model: String(p.model ?? ""), minStatus: String(p.min_status ?? "outage"), provider: String(p.provider ?? ""),
    thresholds: Array.isArray(p.thresholds) ? p.thresholds.join(", ") : "50, 80, 100", multiplier: String(p.multiplier ?? 3), minHourlyUsd: String(p.min_hourly_usd ?? 0.5),
    thresholdPct: String(p.threshold_pct ?? 5), p95Ms: String(p.p95_ms ?? 10000), windowMinutes: String(p.window_minutes ?? 5), minRequests: String(p.min_requests ?? 20),
    qDrop: String(p.drop ?? 0.05), qDays: String(p.window_days ?? 7), qMin: String(p.min_scores ?? 30), sMult: String(p.multiplier ?? 5), sMin: String(p.min_blocked ?? 10), sWindow: String(p.window_minutes ?? 60),
    uPct: String(p.max_unchecked_pct ?? 10), uWindow: String(p.window_minutes ?? 15), uMin: String(p.min_requests ?? 10) };
};

function Field({ label, value, onChange, placeholder, className }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; className?: string }) {
  return <TextInput label={label} value={value} onChange={onChange} placeholder={placeholder} className={className} />;
}

/** Pick any number of channels; none = the alert only shows in the dashboard. */
function ChannelPicker({ value, onChange, channels }: { value: string[]; onChange: (v: string[]) => void; channels: ChannelRow[] }) {
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const names = channels.filter((c) => value.includes(c.id)).map((c) => c.name);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>Notify these channels</Label>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" className="w-full justify-between font-normal" aria-label={`Notify these channels: ${names.length ? names.join(", ") : "dashboard only"}`}>
            <span className="truncate">{names.length ? names.join(", ") : "Dashboard only"}</span>
            <ChevronsUpDown className="size-4 opacity-50" aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
          <Command>
            <CommandList>
              <CommandEmpty>No channels yet. Add one in the Channels tab.</CommandEmpty>
              <CommandGroup>
                {channels.map((c) => (
                  <CommandItem key={c.id} value={`${c.name} ${c.id}`} onSelect={() => toggle(c.id)}>
                    <Check className={`size-4 ${value.includes(c.id) ? "opacity-100" : "opacity-0"}`} aria-hidden />
                    {c.name} <span className="text-xs text-muted-foreground">({c.type})</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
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
      <Tabs defaultValue="alerts">
        <TabsList aria-label="Alerts sections">
          <TabsTrigger value="alerts">Alerts{firing > 0 ? ` (${firing})` : ""}</TabsTrigger>
          <TabsTrigger value="rules">Rules</TabsTrigger>
          {canManage && <TabsTrigger value="channels">Channels</TabsTrigger>}
        </TabsList>

        <TabsContent value="alerts" className="pt-3">
          <TableFrame>
            <Table aria-label="Alert history">
              <TableHeader><TableRow><TableHead>Fired (UTC)</TableHead><TableHead>State</TableHead><TableHead>Severity</TableHead><TableHead>Type</TableHead><TableHead>What happened</TableHead><TableHead>Resolved (UTC)</TableHead></TableRow></TableHeader>
              <TableBody>
                {alerts.length === 0 && <TableRow><TableCell colSpan={6}><EmptyState icon={BellRing} title="No alerts yet" hint="When a rule fires it will be listed here, and sent to your channels." /></TableCell></TableRow>}
                {alerts.map((a) => (
                  <TableRow key={a.id} tabIndex={0} className="cursor-pointer" onClick={() => setAlertOpen(a)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setAlertOpen(a); } }}>
                    <TableCell className="whitespace-nowrap font-mono text-xs">{a.fired_at.slice(0, 19).replace("T", " ")}</TableCell>
                    <TableCell><Tone tone={a.resolved_at ? "good" : "bad"}>{a.resolved_at ? "Resolved" : "Firing"}</Tone></TableCell>
                    <TableCell><Tone tone={SEV[a.severity] ?? "neutral"}>{a.severity}</Tone></TableCell>
                    <TableCell>{TYPE_NAME[a.type] ?? a.type}</TableCell>
                    <TableCell>{a.title}</TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-xs">{a.resolved_at ? a.resolved_at.slice(0, 19).replace("T", " ") : ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        </TabsContent>

        <TabsContent value="rules" className="flex flex-col gap-3 pt-3">
          {canManage && (
            <div><Button onClick={() => { setRuleErr(null); setRuleDlg({ id: null, input: empty() }); }}>New rule</Button></div>
          )}
          <TableFrame>
            <Table aria-label="Alert rules">
              <TableHeader><TableRow><TableHead>Rule</TableHead><TableHead>Condition</TableHead><TableHead>Scope</TableHead><TableHead>Notifies</TableHead><TableHead>Enabled</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
              <TableBody>
                {rules.length === 0 && <TableRow><TableCell colSpan={6}><EmptyState icon={Bell} title="No rules" hint="Add a rule to be told about spending jumps, errors, slow answers or provider outages." /></TableCell></TableRow>}
                {rules.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-medium">{r.name}<div className="text-xs font-normal text-muted-foreground">{TYPE_NAME[r.type]}</div></TableCell>
                    <TableCell className="text-sm">{summary(r)}</TableCell>
                    <TableCell>{r.project_id ? projects.find((p) => p.id === r.project_id)?.name ?? "one project" : "Whole organization"}</TableCell>
                    <TableCell>{r.channel_ids.length === 0 ? <span className="text-muted-foreground">Dashboard only</span> : `${r.channel_ids.length} channel${r.channel_ids.length === 1 ? "" : "s"}`}</TableCell>
                    <TableCell><Switch checked={r.enabled} disabled={!canManage || pending} onCheckedChange={(v) => run(() => toggleRule(r.id, v))} aria-label={`Enable ${r.name}`} /></TableCell>
                    <TableCell>
                      {canManage && (
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="outline" onClick={() => { setRuleErr(null); setRuleDlg({ id: r.id, input: fromRule(r) }); }}>Edit</Button>
                          <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" disabled={pending} onClick={() => run(() => deleteRule(r.id))}>Delete</Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        </TabsContent>

        {canManage && (
          <TabsContent value="channels" className="flex flex-col gap-3 pt-3">
            <Card>
              <CardHeader>
                <CardTitle>Add a channel</CardTitle>
                <CardDescription>Webhooks are signed: header <code>X-Gateway-Signature: sha256=HMAC(secret, timestamp + &quot;.&quot; + body)</code> with <code>X-Gateway-Timestamp</code>. Slack uses an incoming-webhook URL.</CardDescription>
              </CardHeader>
              <CardContent>
                <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); run(() => createChannel(orgId, chType, chName, chTarget), () => { setChName(""); setChTarget(""); }); }}>
                  <SimpleSelect label="Channel type" value={chType} onChange={setChType} items={[["webhook", "Webhook"], ["slack", "Slack"], ["email", "Email"]]} className="w-40" />
                  <Field label="Name" value={chName} onChange={setChName} placeholder="On-call" className="w-48" />
                  <Field label={chType === "email" ? "Email address" : "URL"} value={chTarget} onChange={setChTarget} placeholder={chType === "email" ? "oncall@company.com" : "https://..."} className="w-full max-w-96" />
                  <Button type="submit" disabled={pending || !chName.trim() || !chTarget.trim()}>Add channel</Button>
                </form>
              </CardContent>
            </Card>
            <TableFrame>
              <Table aria-label="Notification channels">
                <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Type</TableHead><TableHead>Target</TableHead><TableHead>Enabled</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                <TableBody>
                  {channels.length === 0 && <TableRow><TableCell colSpan={5}><EmptyState icon={Webhook} title="No channels yet" hint="Alerts still show up on this page. Add a webhook or email to be notified elsewhere." /></TableCell></TableRow>}
                  {channels.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className="font-medium">{c.name}</TableCell>
                      <TableCell>{c.type}</TableCell>
                      <TableCell className="max-w-xs truncate">{c.type === "email" ? c.target : c.target.replace(/^(https?:\/\/[^/]+\/).*/, "$1…")}</TableCell>
                      <TableCell><Switch checked={c.enabled} disabled={pending} onCheckedChange={(v) => run(() => toggleChannel(c.id, v))} aria-label={`Enable ${c.name}`} /></TableCell>
                      <TableCell>
                        <div className="flex justify-end gap-1">
                          {c.type === "webhook" && <Button size="sm" variant="outline" onClick={() => setSecretDlg(c)}>Signing secret</Button>}
                          <Button size="sm" variant="outline" className="text-[color:var(--destructive-text)]" disabled={pending} onClick={() => run(() => deleteChannel(c.id))}>Delete</Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableFrame>
          </TabsContent>
        )}
      </Tabs>

      <Dialog isOpen={alertOpen !== null} onClose={() => setAlertOpen(null)} title={alertOpen?.title ?? ""} footer={<Button onClick={() => setAlertOpen(null)}>Close</Button>}>
        {alertOpen && (
          <div className="flex flex-col gap-2 text-sm">
            <p>Rule: <strong>{ruleName(alertOpen.rule_id)}</strong> · {alertOpen.resolved_at ? "resolved" : "firing"}</p>
            <pre tabIndex={0} className="max-h-72 overflow-auto rounded-lg border bg-secondary/50 p-3 text-xs">{JSON.stringify(alertOpen.details, null, 2)}</pre>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={secretDlg !== null} onClose={() => setSecretDlg(null)} title={`Signing secret for ${secretDlg?.name ?? ""}`} footer={<Button onClick={() => setSecretDlg(null)}>Close</Button>}>
        <div className="flex flex-col gap-2 text-sm">
          <p>Verify each delivery by recomputing <code>sha256=HMAC_SHA256(secret, timestamp + &quot;.&quot; + raw body)</code> and comparing it to <code>X-Gateway-Signature</code>. Reject old timestamps.</p>
          <Input aria-label="Signing secret" readOnly value={secretDlg?.secret ?? ""} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        </div>
      </Dialog>

      <Dialog
        isOpen={ruleDlg !== null}
        onClose={() => setRuleDlg(null)}
        title={ruleDlg?.id ? "Edit rule" : "New rule"}
        footer={<><Button variant="ghost" onClick={() => setRuleDlg(null)}>Cancel</Button>
          <Button disabled={pending} onClick={() => ruleDlg && start(async () => {
            const r = await saveRule(orgId, ruleDlg.id, ruleDlg.input);
            if (r.ok) { setRuleDlg(null); setFlash({ kind: "success", text: r.message ?? "Saved." }); } else setRuleErr(r.error);
          })}>Save rule</Button></>}
      >
        {ruleDlg && (
          <div className="flex flex-col gap-4">
            {ruleErr && <FlashAlert flash={{ kind: "danger", text: ruleErr }} />}
            <Field label="Name" value={ruleDlg.input.name} onChange={(v) => set({ name: v })} />
            {ruleDlg.id === null && (
              <SimpleSelect label="Rule type" value={ruleDlg.input.type} onChange={(v) => set({ type: v as RuleInput["type"] })} items={TYPES} />
            )}
            {ruleDlg.input.type === "budget" && <Field label="Notify at (% of a budget, comma separated)" value={ruleDlg.input.thresholds} onChange={(v) => set({ thresholds: v })} />}
            {ruleDlg.input.type === "spend_anomaly" && (<><Field label="Fire above this multiple of the usual hourly spend" value={ruleDlg.input.multiplier} onChange={(v) => set({ multiplier: v })} /><Field label="Ignore hourly spend below (USD)" value={ruleDlg.input.minHourlyUsd} onChange={(v) => set({ minHourlyUsd: v })} /></>)}
            {ruleDlg.input.type === "error_rate" && (<><Field label="Server-error rate above (%)" value={ruleDlg.input.thresholdPct} onChange={(v) => set({ thresholdPct: v })} /><Field label="Over the last (minutes)" value={ruleDlg.input.windowMinutes} onChange={(v) => set({ windowMinutes: v })} /><Field label="Only with at least this many requests" value={ruleDlg.input.minRequests} onChange={(v) => set({ minRequests: v })} /></>)}
            {ruleDlg.input.type === "latency" && (<><Field label="p95 latency above (ms)" value={ruleDlg.input.p95Ms} onChange={(v) => set({ p95Ms: v })} /><Field label="Over the last (minutes)" value={ruleDlg.input.windowMinutes} onChange={(v) => set({ windowMinutes: v })} /><Field label="Only with at least this many requests" value={ruleDlg.input.minRequests} onChange={(v) => set({ minRequests: v })} /></>)}
            {ruleDlg.input.type === "quality_drop" && (<><Field label="Alert when the average score falls by more than (0 to 1)" value={ruleDlg.input.qDrop} onChange={(v) => set({ qDrop: v })} /><Field label="Compare the last (days) with the days before" value={ruleDlg.input.qDays} onChange={(v) => set({ qDays: v })} /><Field label="Only with at least this many scores in each period" value={ruleDlg.input.qMin} onChange={(v) => set({ qMin: v })} /></>)}
            {ruleDlg.input.type === "security_spike" && (<><Field label="Alert when refused requests are more than this many times the usual" value={ruleDlg.input.sMult} onChange={(v) => set({ sMult: v })} /><Field label="Over the last (minutes)" value={ruleDlg.input.sWindow} onChange={(v) => set({ sWindow: v })} /><Field label="Only with at least this many refused requests" value={ruleDlg.input.sMin} onChange={(v) => set({ sMin: v })} /><p className="text-xs text-muted-foreground">“Usual” is the same window at the same time of day over the last 7 days. Only requests the security guardrails refused count.</p></>)}
            {ruleDlg.input.type === "security_unchecked" && (<><Field label="Alert when more than this percent of requests could not be checked" value={ruleDlg.input.uPct} onChange={(v) => set({ uPct: v })} /><Field label="Over the last (minutes)" value={ruleDlg.input.uWindow} onChange={(v) => set({ uWindow: v })} /><Field label="Only with at least this many requests that needed a check" value={ruleDlg.input.uMin} onChange={(v) => set({ uMin: v })} /><p className="text-xs text-muted-foreground">A request “could not be checked” when a model guardrail (prompt injection, harmful content, names) was on but the security service was down, slow or missing. A guardrail that lets requests through when it cannot run is silent about this, so this rule tells you.</p></>)}
            {ruleDlg.input.type === "provider_outage" && (
              <>
                <SimpleSelect label="Alert when" value={ruleDlg.input.minStatus} onChange={(v) => set({ minStatus: v })} items={[["outage", "A provider is in outage"], ["degraded", "A provider is degraded or in outage"]]} />
                <Field label="Only this provider (optional)" value={ruleDlg.input.provider} onChange={(v) => set({ provider: v })} placeholder="azure-openai" />
              </>
            )}
            {ruleDlg.input.type !== "budget" && ruleDlg.input.type !== "provider_outage" && ruleDlg.input.type !== "security_spike" && ruleDlg.input.type !== "security_unchecked" && <Field label="Only this model (optional)" value={ruleDlg.input.model} onChange={(v) => set({ model: v })} placeholder="gpt-5-mini" />}
            <SimpleSelect label="Scope" value={ruleDlg.input.projectId || "_org"} onChange={(v) => set({ projectId: v === "_org" ? "" : v })} items={[["_org", "Whole organization"] as const, ...projects.map((p) => [p.id, `Project: ${p.name}`] as const)]} />
            <ChannelPicker value={ruleDlg.input.channelIds} onChange={(channelIds) => set({ channelIds })} channels={channels} />
          </div>
        )}
      </Dialog>
    </div>
  );
}
