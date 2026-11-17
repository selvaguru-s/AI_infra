import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { estimateEval, type DatasetStats, type Estimate, type Price } from "@/lib/eval-estimate";
import { resolveRubric } from "@/lib/eval-rubrics";

// Module 3.9a: loading the inputs of an evaluation (dataset sizes, tenant prices) and creating a run with the CALLER's Supabase
// client, so RLS and the database guards (freezing, same-org, queued start) apply to every write.

const MODEL = /^[a-z0-9@._:/-]{1,200}$/;

type CatalogRow = { public_name: string; priority: number; input_price: number | string; output_price: number | string; capabilities: { chat?: boolean } | null };

/** The price a tenant pays for each model's first-choice route (provider price plus the org's markup), from the public catalog RPC. */
export async function loadPrices(supabase: SupabaseClient, orgId: string, models: string[]): Promise<{ ok: true; prices: Price[] } | { ok: false; error: string }> {
  const { data, error } = await supabase.rpc("model_catalog", { p_org: orgId });
  if (error || !data) return { ok: false, error: "Could not read model prices. Try again." };
  const rows = data as CatalogRow[];
  const prices: Price[] = [];
  for (const m of models) {
    const routes = rows.filter((r) => r.public_name === m).sort((a, b) => a.priority - b.priority);
    if (routes.length === 0 || !routes[0].capabilities?.chat) return { ok: false, error: `“${m}” is not a chat model you can use.` };
    prices.push({ model: m, inputPrice: Number(routes[0].input_price), outputPrice: Number(routes[0].output_price) });
  }
  return { ok: true, prices };
}

export async function loadStats(supabase: SupabaseClient, datasetId: string): Promise<DatasetStats | null> {
  const { data, error } = await supabase.rpc("dataset_stats", { p_dataset: datasetId });
  const r = (data as Record<string, number | string>[] | null)?.[0];
  if (error || !r) return null;
  return { items: Number(r.items), inputChars: Number(r.input_chars), answerChars: Number(r.answer_chars), answers: Number(r.answers), expectedChars: Number(r.expected_chars), messages: Number(r.messages) };
}

export type RunSetup = { datasetId: string; candidates: string[]; judgeModel: string; rubricKind: string; rubricText?: string; compareOriginal: boolean };

function checkSetup(s: RunSetup): string | null {
  if (s.candidates.length < 1 || s.candidates.length > 6) return "Choose 1 to 6 models to compare.";
  if (new Set(s.candidates).size !== s.candidates.length) return "Each model can be chosen once.";
  if ([...s.candidates, s.judgeModel].some((m) => !MODEL.test(m))) return "Choose valid models.";
  return null;
}

/** What the run would cost, computed here from the dataset and the tenant's prices (never from numbers sent by the browser). */
export async function estimateRun(supabase: SupabaseClient, orgId: string, s: RunSetup): Promise<{ ok: true; estimate: Estimate; rubricText: string; rubricKind: string } | { ok: false; error: string }> {
  const bad = checkSetup(s);
  if (bad) return { ok: false, error: bad };
  const rubric = resolveRubric(s.rubricKind, s.rubricText);
  if (!rubric.ok) return rubric;
  const stats = await loadStats(supabase, s.datasetId);
  if (!stats) return { ok: false, error: "Could not read the dataset." };
  if (stats.items === 0) return { ok: false, error: "This dataset has no items marked “Use”. Switch some on first." };
  const pr = await loadPrices(supabase, orgId, [...s.candidates, s.judgeModel]);
  if (!pr.ok) return pr;
  const candidates = pr.prices.slice(0, s.candidates.length), judge = pr.prices[s.candidates.length];
  return { ok: true, estimate: estimateEval({ stats, candidates, judge, rubricChars: rubric.text.length, compareOriginal: s.compareOriginal }), rubricText: rubric.text, rubricKind: rubric.kind };
}

/**
 * Creates a queued run. The estimate is stored with it, and unless the caller gives a cost cap the run is capped at 1.5x the high end
 * of its own estimate, so a surprise (long answers, retries) cannot run away. The database freezes the dataset.
 */
export async function createRun(
  supabase: SupabaseClient,
  p: { orgId: string; projectId: string; name: string; setup: RunSetup; maxCostUsd?: number },
): Promise<{ ok: true; runId: string; estimate: Estimate; maxCostUsd: number } | { ok: false; error: string }> {
  const est = await estimateRun(supabase, p.orgId, p.setup);
  if (!est.ok) return est;
  const cap = p.maxCostUsd ?? Math.max(0.0001, Math.round(est.estimate.highUsd * 1.5 * 10000) / 10000);
  if (!(cap > 0) || cap > 100_000) return { ok: false, error: "The cost cap must be more than $0." };
  const { data, error } = await supabase.from("eval_runs").insert({
    org_id: p.orgId, project_id: p.projectId, dataset_id: p.setup.datasetId, name: p.name.trim() || null, candidates: p.setup.candidates, judge_model: p.setup.judgeModel,
    rubric_kind: est.rubricKind, rubric_text: est.rubricText, compare_original: p.setup.compareOriginal, max_cost_usd: cap, estimate: est.estimate,
  }).select("id").single();
  if (error || !data) return { ok: false, error: error?.message?.includes("no included items") ? "This dataset has no items marked “Use”." : "Could not start the run." };
  return { ok: true, runId: data.id, estimate: est.estimate, maxCostUsd: cap };
}
