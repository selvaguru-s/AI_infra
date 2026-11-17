"use server";

// Module 3.9a: evaluation actions (the pages arrive in 3.9d, the worker in 3.9b). The org and project come from the verified session;
// RLS and the guards from migration 27 re-check every write.

import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import type { Estimate } from "@/lib/eval-estimate";
import { createRun, estimateRun, type RunSetup } from "@/lib/eval-store";
import { MAX_RUBRIC_CHARS, MIN_RUBRIC_CHARS } from "@/lib/eval-rubrics";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type EvalResult = { ok: true; message: string; id?: string; estimate?: Estimate } | { ok: false; error: string };

async function writer() {
  const ctx = await requireCap("logs.view");
  if (!can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can run evaluations." } as const;
  if (!ctx.project) return { ok: false, error: "Select a project first." } as const;
  return { ok: true, ctx, project: ctx.project } as const;
}

/** What a run would cost, before anything is started. */
export async function estimateEvalRun(setup: RunSetup): Promise<EvalResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(setup.datasetId)) return { ok: false, error: "Choose a dataset." };
  const supabase = await createClient();
  const r = await estimateRun(supabase, w.ctx.org.id, setup);
  return r.ok ? { ok: true, message: "Estimate ready.", estimate: r.estimate } : r;
}

export async function startEvalRun(name: string, setup: RunSetup, maxCostUsd?: number): Promise<EvalResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(setup.datasetId)) return { ok: false, error: "Choose a dataset." };
  if (name.length > 100) return { ok: false, error: "Name: up to 100 characters." };
  const supabase = await createClient();
  const { data: ds } = await supabase.from("datasets").select("project_id").eq("id", setup.datasetId).maybeSingle();
  if (!ds || ds.project_id !== w.project.id) return { ok: false, error: "Choose a dataset of this project." };
  const r = await createRun(supabase, { orgId: w.ctx.org.id, projectId: w.project.id, name, setup, maxCostUsd });
  if (!r.ok) return r;
  revalidatePath("/evals");
  revalidatePath("/datasets", "layout");
  return { ok: true, message: "The run is queued. The dataset is now frozen so results stay comparable.", id: r.runId, estimate: r.estimate };
}

/** Asks the worker to stop after the item it is on; results so far are kept. */
export async function cancelEvalRun(runId: string): Promise<EvalResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(runId)) return { ok: false, error: "Unknown run." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("eval_runs").update({ cancel_requested: true }).eq("id", runId).eq("org_id", w.ctx.org.id).in("status", ["queued", "running"]).select("id");
  if (error || !data?.length) return { ok: false, error: "This run is not running any more." };
  revalidatePath("/evals", "layout");
  return { ok: true, message: "Stopping after the current item. Results so far are kept." };
}

export async function deleteEvalRun(runId: string): Promise<EvalResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(runId)) return { ok: false, error: "Unknown run." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("eval_runs").delete().eq("id", runId).eq("org_id", w.ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Only finished runs can be deleted. Cancel a running one first." };
  revalidatePath("/evals", "layout");
  return { ok: true, message: "Run deleted with its results." };
}

export async function saveRubric(id: string | null, name: string, instructions: string): Promise<EvalResult> {
  const w = await writer();
  if (!w.ok) return w;
  const n = name.trim(), t = instructions.trim();
  if (n.length < 1 || n.length > 80) return { ok: false, error: "Name: 1 to 80 characters." };
  if (t.length < MIN_RUBRIC_CHARS || t.length > MAX_RUBRIC_CHARS) return { ok: false, error: `Instructions: ${MIN_RUBRIC_CHARS} to ${MAX_RUBRIC_CHARS} characters.` };
  const supabase = await createClient();
  if (id) {
    if (!UUID.test(id)) return { ok: false, error: "Unknown rubric." };
    const { data, error } = await supabase.from("eval_rubrics").update({ name: n, instructions: t }).eq("id", id).eq("org_id", w.ctx.org.id).select("id");
    if (error || !data?.length) return { ok: false, error: error?.code === "23505" ? "A rubric with this name already exists." : "Could not save the rubric." };
    return { ok: true, message: "Rubric saved. Runs already made keep the text they used.", id };
  }
  const { data, error } = await supabase.from("eval_rubrics").insert({ org_id: w.ctx.org.id, name: n, instructions: t }).select("id").single();
  if (error || !data) return { ok: false, error: error?.code === "23505" ? "A rubric with this name already exists." : "Could not save the rubric." };
  return { ok: true, message: "Rubric saved.", id: data.id };
}

export async function deleteRubric(id: string): Promise<EvalResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(id)) return { ok: false, error: "Unknown rubric." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("eval_rubrics").delete().eq("id", id).eq("org_id", w.ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not delete the rubric." };
  return { ok: true, message: "Rubric deleted. Runs already made keep the text they used." };
}

export type RunProgress = { id: string; status: string; progress_done: number; progress_total: number; costUsd: number; error: string | null };

/** Live progress for the runs on screen (the list and a run page poll this every couple of seconds). Only the caller's runs come back (RLS). */
export async function evalProgress(runIds: string[]): Promise<RunProgress[]> {
  await requireCap("logs.view");
  const ids = runIds.filter((i) => UUID.test(i)).slice(0, 50);
  if (ids.length === 0) return [];
  const supabase = await createClient();
  const { data } = await supabase.from("eval_runs").select("id, status, progress_done, progress_total, totals, error").in("id", ids);
  return ((data ?? []) as { id: string; status: string; progress_done: number; progress_total: number; totals: { cost_usd?: number; judge_cost_usd?: number } | null; error: string | null }[])
    .map((r) => ({ id: r.id, status: r.status, progress_done: r.progress_done, progress_total: r.progress_total, costUsd: Number(r.totals?.cost_usd ?? 0) + Number(r.totals?.judge_cost_usd ?? 0), error: r.error }));
}
