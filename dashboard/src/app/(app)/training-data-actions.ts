"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { estimateMovedTooFar, estimateUsd, hasWeakCriteria, type RelabelEstimate } from "@/lib/relabel";
import { loadTeachers, loadWeakStats, priceOf } from "@/lib/relabel-store";
import { buildFormProblem, buildParams, type BuildForm } from "@/lib/training-build";
import { REQUEST_ID, type SampleFilters } from "@/lib/training-samples";
import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "./actions";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8086";

/**
 * Delete one collected sample, or every sample of the current project (requestId = null). The dashboard cannot write to ClickHouse, so
 * the gateway does it after checking, with the caller's own session token, that they are an owner or admin of the org.
 */
async function deleteViaGateway(requestId: string | null): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  if (requestId !== null && !REQUEST_ID.test(requestId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/admin/v1/training/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ org_id: ctx.org.id, project_id: ctx.project.id, ...(requestId ? { request_id: requestId } : {}) }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now. Nothing was deleted." };
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) return { ok: false, error: body?.error?.message ?? "Nothing was deleted. Try again." };
  revalidatePath("/training");
  return { ok: true, message: requestId ? "Sample deleted." : "All training samples of this project were deleted." };
}

export async function deleteTrainingSample(requestId: string): Promise<ActionResult> {
  return deleteViaGateway(requestId);
}

export async function deleteAllTrainingSamples(): Promise<ActionResult> {
  return deleteViaGateway(null);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Queue a training-dataset build for the current project (Phase 5, F5). The row is inserted AS THE USER (row-level security: owner, admin or
 * developer of the org); the builder worker picks it up. The org and project come from the session, never from the caller.
 */
export async function queueTrainingBuild(form: BuildForm, filters: SampleFilters, confirmedUsd?: number): Promise<ActionResult> {
  const ctx = await requireCap("logs.view");
  if (!ctx.project || !can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can build datasets. Select a project first." };
  const problem = buildFormProblem(form);
  if (problem) return { ok: false, error: problem };
  const supabase = await createClient();
  let relabelUsd: number | undefined;
  if (form.relabelOn) {
    // Rewriting spends the organization's credit: it needs a teacher the platform allowed, a sane cap, and an estimate the person saw. The estimate is made again
    // HERE (the number from the browser is not trusted); if it moved far from what they confirmed, they look again before anything is charged.
    const cap = Number(form.relabelCap);
    if (!(cap > 0) || !Number.isFinite(cap) || cap > 1000) return { ok: false, error: "The most you will spend must be more than $0 and at most $1,000." };
    if (typeof confirmedUsd !== "number" || !Number.isFinite(confirmedUsd) || confirmedUsd < 0) return { ok: false, error: "Estimate the cost and confirm it before you start." };
    if (!hasWeakCriteria({ dropThumbsDown: form.dropThumbsDown, minScore: form.minScore }, filters.minScore)) return { ok: false, error: "To rewrite weak answers, say which answers are weak: leave out thumbs-down answers, or set a minimum quality score." };
    const teacher = (await loadTeachers(supabase, ctx.org.id)).find((t) => t.id === form.relabelTeacher);
    if (!teacher) return { ok: false, error: "That model is not offered for rewriting answers." };
    let now: number;
    try {
      now = estimateUsd((await loadWeakStats(supabase, ctx.org.id, ctx.project.id, form, filters)).stats, priceOf(teacher));
    } catch {
      return { ok: false, error: "The training data store is not reachable right now, so the cost could not be checked. Try again in a moment." };
    }
    if (estimateMovedTooFar(confirmedUsd, now)) return { ok: false, error: `The cost estimate changed since you looked at it: it is now about $${now.toFixed(2)}. Estimate again and confirm.` };
    relabelUsd = now;
  }
  const { error } = await supabase.from("dataset_builds").insert({ org_id: ctx.org.id, project_id: ctx.project.id, name: form.name.trim(), params: buildParams(form, filters, relabelUsd) });
  if (error) return { ok: false, error: error.code === "42501" ? "You are not allowed to build datasets here." : error.code === "22023" ? error.message : "Could not start the build. Try again." };
  revalidatePath("/training");
  return { ok: true, message: form.relabelOn ? "Build started. Weak answers are rewritten first, so it takes longer; this page updates by itself." : "Build started. It usually takes less than a minute; this page updates by itself." };
}

/**
 * The cost estimate for rewriting weak answers (F6): counts the weak answers of the current filters and prices them at the teacher's price for this organization.
 * Nothing is sent to the teacher and nothing is charged.
 */
export async function estimateRelabelCost(form: BuildForm, filters: SampleFilters): Promise<{ ok: true; estimate: Omit<RelabelEstimate, "key"> } | { ok: false; error: string }> {
  const ctx = await requireCap("logs.view");
  if (!ctx.project || !can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can build datasets. Select a project first." };
  const supabase = await createClient();
  const teacher = (await loadTeachers(supabase, ctx.org.id)).find((t) => t.id === form.relabelTeacher);
  if (!teacher) return { ok: false, error: "Choose one of the teacher models in the list." };
  if (!hasWeakCriteria({ dropThumbsDown: form.dropThumbsDown, minScore: form.minScore }, filters.minScore)) return { ok: false, error: "To rewrite weak answers, say which answers are weak: leave out thumbs-down answers, or set a minimum quality score." };
  if (form.minScore.trim() !== "" && !(Number(form.minScore) >= 0 && Number(form.minScore) <= 1)) return { ok: false, error: "The minimum score must be a number from 0 to 1, or empty for no minimum." };
  try {
    const { stats, capped } = await loadWeakStats(supabase, ctx.org.id, ctx.project.id, form, filters);
    return { ok: true, estimate: { teacher: teacher.id, weak: stats.weak, promptTokens: stats.promptTokens, answerTokens: stats.answerTokens, usd: estimateUsd(stats, priceOf(teacher)), capped } };
  } catch {
    return { ok: false, error: "The training data store is not reachable right now. Try again in a moment." };
  }
}

/** Remove a finished build from the list (the dataset it made stays). */
export async function deleteTrainingBuild(id: string): Promise<ActionResult> {
  const ctx = await requireCap("logs.view");
  if (!UUID.test(id) || !ctx.project || !can(ctx.role, "keys.manage")) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.from("dataset_builds").delete().eq("id", id).eq("project_id", ctx.project.id);
  if (error) return { ok: false, error: "Could not remove it. Try again." };
  revalidatePath("/training");
  return { ok: true, message: "Removed." };
}
