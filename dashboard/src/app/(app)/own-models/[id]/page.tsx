import { notFound } from "next/navigation";
import { OwnModelDetailView } from "@/components/own-model-detail-view";
import { requireCap } from "@/lib/data";
import { loadTrafficByModel } from "@/lib/own-model-traffic";
import { estimateSavings } from "@/lib/savings-own-model";
import { loadBaseModels, loadRequest, loadTrainingDatasets } from "@/lib/own-models-store";
import { hasQuote, rolloutScoreLine, trainingEstimate, type Gate, type Rollout, type Shadow, type ShadowExample, type VersionRow } from "@/lib/own-models";
import { loadTrials } from "@/lib/trials";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default async function OwnModelPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCap("logs.view");
  const { id } = await params;
  if (!ctx.project || !UUID.test(id)) notFound();
  const supabase = await createClient();
  const found = await loadRequest(supabase, ctx.project.id, id);
  if (!found) notFound();
  const r = found.request;
  // owners, admins and billing may read the balance; for everyone else the database returns no row and the dialog simply does not compare
  const { data: bal } = await supabase.from("org_balances").select("balance_micro").eq("org_id", ctx.org.id).maybeSingle();
  const [traffic, bases] = await Promise.all([loadTrafficByModel(ctx.org.id, ctx.project.id), loadBaseModels(supabase)]);
  const { data: gateData } = r.model_id ? await supabase.rpc("own_model_gate", { p_request: r.id }) : { data: null };
  const gate = (gateData ?? null) as Gate | null;
  const [{ data: shadowData }, { data: exampleRows }] = r.model_id
    ? await Promise.all([supabase.rpc("own_model_shadow", { p_request: r.id }), supabase.from("own_model_shadow_results").select("id, question, original_answer, own_answer, verdict, error, judge_error, created_at").eq("request_id", r.id).order("id", { ascending: false }).limit(5)])
    : [{ data: null }, { data: [] }];
  const shadow = (shadowData ?? null) as Shadow | null;
  const examples = (exampleRows ?? []) as ShadowExample[];
  const { data: rolloutData } = r.model_id && r.status === "live" ? await supabase.rpc("own_model_rollout", { p_request: r.id }) : { data: null };
  const rollout = (rolloutData ?? null) as Rollout | null;
  let scoreLine: string | null = null;
  if (rollout?.trial_id && rollout.model) {
    const trial = (await loadTrials(supabase, ctx.org.id, ctx.project.id)).find((t) => t.id === rollout.trial_id);
    if (trial) scoreLine = rolloutScoreLine(rollout.model, r.source_model, trial.canary, trial.baseline);
  }
  const { data: versionData } = await supabase.rpc("own_model_versions", { p_request: r.id });
  const versions = ((versionData ?? []) as VersionRow[]);
  const older = versions.find((v) => v.version < r.version && v.rollout_state === "full")?.model ?? null;   // an older version that serves the requests: the rest of a rollout goes to it
  const mayAsk = can(ctx.role, "keys.manage") && (r.status === "live" || r.status === "retired");
  const datasets = mayAsk ? await loadTrainingDatasets(supabase, ctx.project.id) : [];
  const base = bases.find((b) => b.hf_repo === r.base_model_repo);
  const prices = hasQuote(r) ? r : { input_price_per_1m: base?.input_price_per_1m ?? null, output_price_per_1m: base?.output_price_per_1m ?? null };
  const savings = estimateSavings(traffic[r.source_model], { input: prices.input_price_per_1m, output: prices.output_price_per_1m }, hasQuote(r) ? r.train_price_usd : base ? trainingEstimate(base, r.train_examples) : null);
  return <OwnModelDetailView versions={versions} older={older} datasets={datasets} mayAsk={mayAsk} rollout={rollout} scoreLine={scoreLine} canRoll={can(ctx.role, "keys.manage")} shadow={shadow} examples={examples} gate={gate} balanceMicro={bal ? Number(bal.balance_micro) : null} savings={savings} request={found.request} events={found.events} canAccept={can(ctx.role, "projects.manage")} canCancel={can(ctx.role, "keys.manage")} />;
}
