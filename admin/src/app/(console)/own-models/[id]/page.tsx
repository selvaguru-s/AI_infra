import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@gateway/ui/components/page-header";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { requireOperator } from "@/lib/operator";
import { OwnModelActions } from "@/components/admin/own-model-actions";
import { asGoodPercent, canStopRollout, modelNameOf, titleOf, versionLine, GATE_WORD, rolloutLine, paidLine, shadowLine, scoreLine, STATUS_WORD, suggestedQuote, type Detail, type ExportExample, type Rollout, type VersionRow } from "@/lib/own-models";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WHO = { customer: "Customer", operator: "Operator", system: "System" } as const;
const usd = (v: number | string | null, d = 2) => (v === null ? "—" : `$${Number(v).toFixed(d)}`);

function Example({ ex }: { ex: ExportExample }) {
  const msgs = Array.isArray(ex.messages) ? (ex.messages as { role?: string; content?: string }[]) : [];
  const last = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
  return (
    <li className="rounded-lg border p-3 text-sm" data-testid="preview-example">
      <div><span className="text-muted-foreground">Question: </span>{last.slice(0, 300)}</div>
      <div><span className="text-muted-foreground">Answer: </span>{ex.answer.slice(0, 300)}</div>
    </li>
  );
}

export default async function OwnModelDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { supabase } = await requireOperator();
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const { data, error } = await supabase.rpc("platform_get_own_model", { p_request: id });
  if (error?.code === "P0002") notFound();
  if (error || !data) throw new Error(`own model: ${error?.message ?? "no data"}`);
  const d = data as Detail;
  const { data: roData } = (data as Detail).request.status === "live" ? await supabase.rpc("platform_own_model_rollout", { p_request: id }) : { data: null };
  const rollout = (roData ?? null) as Rollout | null;
  const { data: verData } = await supabase.rpc("platform_own_model_versions", { p_request: id });
  const versions = (verData ?? []) as VersionRow[];
  const r = d.request;
  const rep = d.report as { read?: number; kept?: number; train?: number; held_out?: number; removed?: Record<string, number>; warnings?: string[]; tokens?: { p50?: number; p95?: number; total?: number }; use_cases?: Record<string, number>; models?: Record<string, number> } | null;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title={titleOf(r)} description={<><Badge variant="outline" data-testid="request-status" data-status={r.status}>{STATUS_WORD[r.status]}</Badge> <span className="ml-1">{r.org_name} · {r.customer_email ?? "unknown customer"} · project {r.project_name}</span> <Link href="/own-models" className="ml-2 underline">All requests</Link></>} />

      <Card>
        <CardHeader><CardTitle>The request</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div><dt className="text-muted-foreground">Base model</dt><dd>{r.base_model_label} <span className="text-muted-foreground">({r.base_model_repo})</span></dd></div>
            <div><dt className="text-muted-foreground">Goal · replaces</dt><dd>{r.goal} · {r.source_model}</dd></div>
            <div><dt className="text-muted-foreground">Dataset</dt><dd>{r.dataset_name} v{r.dataset_version}: {r.train_examples.toLocaleString("en-US")} for training, {r.held_out_examples.toLocaleString("en-US")} held out</dd></div>
            <div><dt className="text-muted-foreground">Quote</dt><dd>{r.train_price_usd === null ? "None yet" : `Training ${usd(r.train_price_usd)} · ${usd(r.input_price_per_1m)} in / ${usd(r.output_price_per_1m)} out per 1M`}</dd></div>
            <div><dt className="text-muted-foreground">Payment</dt><dd data-testid="paid-line">{paidLine(r)}</dd></div>
            {r.model_id && <div><dt className="text-muted-foreground">Model</dt><dd data-testid="model-line">{modelNameOf(r)} on the server as <code>{r.adapter_name}</code></dd></div>}
            {r.note && <div className="sm:col-span-2"><dt className="text-muted-foreground">Customer's note</dt><dd>{r.note}</dd></div>}
          </dl>
        </CardContent>
      </Card>

      <OwnModelActions version={r.version} rolloutOn={canStopRollout(rollout)} id={r.id} name={r.name} status={r.status} hasQuote={r.train_price_usd !== null} servers={d.selfhost_providers} judges={d.judge_models} sourceModel={r.source_model} gate={d.gate} tolerance={Number(r.gate_tolerance)} shadow={d.shadow ?? null}
        prefill={r.train_price_usd !== null ? { train: String(Number(r.train_price_usd)), input: String(Number(r.input_price_per_1m)), output: String(Number(r.output_price_per_1m)), note: r.quote_note ?? "" } : suggestedQuote(d.suggested, r.train_examples)} />

      {(r.model_id || d.gate.status !== "none") && (
        <Card data-testid="gate">
          <CardHeader><CardTitle>Quality check</CardTitle><CardDescription>The new model and {r.source_model} answer the examples held back from training; the judge ({d.gate.judge_model ?? "none"}) scores both. It is charged to the customer&apos;s credit.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p><Badge variant="outline" data-testid="gate-status" data-status={d.gate.status}>{GATE_WORD[d.gate.status]}</Badge> <span className="ml-1">{d.gate.reason}.</span></p>
            {d.gate.own_scored > 0 && <p data-testid="gate-scores">{scoreLine(d.gate)} · scored {d.gate.own_scored} of {d.gate.own_rows} answers</p>}
            {d.gate.status === "pending" && d.gate.run_total ? <p className="text-muted-foreground">{d.gate.run_done ?? 0} of {d.gate.run_total} answers done.</p> : null}
            {d.gate.overridden_at && <p data-testid="gate-override">Released by hand{d.gate.overridden_by_email ? ` by ${d.gate.overridden_by_email}` : ""} on {d.gate.overridden_at.slice(0, 10)}: <em>{d.gate.override_reason}</em></p>}
          </CardContent>
        </Card>
      )}

      {versions.length > 1 && (
        <Card data-testid="versions">
          <CardHeader><CardTitle>Versions</CardTitle><CardDescription>Every version of {r.name} that was trained, oldest first. A new version&apos;s check also runs the previous version when it is live.</CardDescription></CardHeader>
          <CardContent>
            <ul className="flex flex-col gap-2 text-sm">
              {versions.map((v) => (
                <li key={v.id} data-testid="version" data-version={v.version} data-status={v.status}>
                  {v.id === r.id ? <strong>{v.model ?? `${r.name} version ${v.version}`}</strong> : <Link className="font-medium underline" href={`/own-models/${v.id}`}>{v.model ?? `${r.name} version ${v.version}`}</Link>} <Badge variant="outline">{STATUS_WORD[v.status]}</Badge>
                  {v.model ? <span className="ml-2 text-muted-foreground">{versionLine(v)}</span> : null}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {rollout && (
        <Card data-testid="rollout">
          <CardHeader><CardTitle>Rollout</CardTitle><CardDescription>The customer moves requests for {r.source_model} to the model step by step from their own request page. You can only stop it.</CardDescription></CardHeader>
          <CardContent className="text-sm"><p data-testid="rollout-line" data-state={rollout.state}>{rolloutLine(rollout)}</p></CardContent>
        </Card>
      )}

      {d.shadow && (r.status === "training" || r.status === "delivered" || r.status === "live") && (
        <Card data-testid="shadow">
          <CardHeader><CardTitle>Shadow test</CardTitle><CardDescription>Replays a share of the project&apos;s collected {r.source_model} requests against the model and has a judge compare the answers. Charged to the customer&apos;s credit, up to {d.shadow.daily_cap.toLocaleString("en-US")} a day.</CardDescription></CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            <p data-testid="shadow-line">{shadowLine(d.shadow)}</p>
            {d.shadow.judged > 0 && <p data-testid="shadow-good" className="font-medium">{asGoodPercent(d.shadow)}% as good or better</p>}
            <p className="text-muted-foreground">Today {d.shadow.today} of {d.shadow.daily_cap} replays; {d.shadow.errors} could not be answered or judged; cost so far ${Number(d.shadow.cost_usd).toFixed(4)} (the customer pays); {d.shadow.active ? "running" : "not running"}.</p>
          </CardContent>
        </Card>
      )}

      <Card data-testid="health">
        <CardHeader><CardTitle>Dataset health</CardTitle><CardDescription>What the dataset builder found when it made this dataset.</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          {!d.dataset_available && <p>The customer deleted this dataset, so there is nothing to look at or export.</p>}
          {d.dataset_available && !rep && <p className="text-muted-foreground">This dataset has no health report.</p>}
          {rep && (
            <>
              <p>Read {(rep.read ?? 0).toLocaleString("en-US")} samples, kept {(rep.kept ?? 0).toLocaleString("en-US")} ({(rep.train ?? 0).toLocaleString("en-US")} to train on, {(rep.held_out ?? 0).toLocaleString("en-US")} held out).
                {rep.tokens?.p95 ? ` The longest 5% of samples are about ${rep.tokens.p95.toLocaleString("en-US")} tokens or more.` : ""}</p>
              {rep.removed && Object.keys(rep.removed).length > 0 && <p className="text-muted-foreground">Removed: {Object.entries(rep.removed).map(([k, v]) => `${v.toLocaleString("en-US")} ${k}`).join(", ")}.</p>}
              {rep.use_cases && <p className="text-muted-foreground">Use cases: {Object.entries(rep.use_cases).map(([k, v]) => `${k} (${v})`).join(", ")}</p>}
              {rep.models && <p className="text-muted-foreground">Answered by: {Object.entries(rep.models).map(([k, v]) => `${k} (${v})`).join(", ")}</p>}
              {(rep.warnings ?? []).map((w) => <p key={w}>Note: {w}</p>)}
            </>
          )}
        </CardContent>
      </Card>

      <Card data-testid="samples">
        <CardHeader><CardTitle>A few examples</CardTitle><CardDescription>The text is already masked. Only a few are shown here; download the files to see all.</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">For training</h3>
          <ul className="flex flex-col gap-2">{d.preview.train.length === 0 ? <li className="text-sm text-muted-foreground">None.</li> : d.preview.train.map((ex, i) => <Example key={i} ex={ex} />)}</ul>
          <h3 className="text-sm font-medium">Held out for testing</h3>
          <ul className="flex flex-col gap-2">{d.preview.held_out.length === 0 ? <li className="text-sm text-muted-foreground">None.</li> : d.preview.held_out.map((ex, i) => <Example key={i} ex={ex} />)}</ul>
        </CardContent>
      </Card>

      <Card data-testid="export">
        <CardHeader><CardTitle>Training files</CardTitle>
          <CardDescription>{d.can_export ? "Every download is written to the log below (who, when, how many examples)." : "Downloads are only possible while the request is waiting for the customer, accepted, or in training."}</CardDescription></CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            {(["train", "held_out"] as const).map((part) => (
              <form key={part} method="POST" action={`/own-models/${r.id}/export`}>
                <input type="hidden" name="part" value={part} />
                <Button type="submit" variant="outline" disabled={!d.can_export}>{part === "train" ? "Download training file (JSONL)" : "Download held-out file (JSONL)"}</Button>
              </form>
            ))}
          </div>
          <h3 className="text-sm font-medium">Download log</h3>
          {d.exports.length === 0 ? <p className="text-sm text-muted-foreground">Nothing has been downloaded yet.</p> : (
            <ul className="flex flex-col gap-1 text-sm" data-testid="export-log">
              {d.exports.map((e) => <li key={e.id}><time className="text-muted-foreground" dateTime={e.at}>{e.at.slice(0, 16).replace("T", " ")} UTC</time> · {e.actor_email ?? "unknown"} downloaded the {e.part === "train" ? "training" : "held-out"} file ({e.row_count.toLocaleString("en-US")} examples)</li>)}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>History</CardTitle></CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-2 text-sm" data-testid="history">
            {[...d.events].reverse().map((e) => <li key={e.id}><time className="text-muted-foreground" dateTime={e.created_at}>{e.created_at.slice(0, 16).replace("T", " ")} UTC</time> · <strong>{WHO[e.actor_kind]}</strong>: {STATUS_WORD[e.to_status]}{e.note ? <> — <em>{e.note}</em></> : null}</li>)}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
