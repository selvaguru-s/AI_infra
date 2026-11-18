"use server";

// Module 3.14b-2: start, apply and discard a canary trial, and the buttons on a weekly suggestion. A trial = a split rule (3.14b-1) + two quality
// monitors + a record. Every step is a user click (decision D8); nothing is switched on its own.

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireCap } from "@/lib/data";
import { validateMonitor } from "@/lib/quality-math";
import { TRIAL_SPLIT_PCT, trialMonitors } from "@/lib/trial-math";
import type { ActionResult } from "./actions";

const MODEL = /^[a-z0-9@._:/-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function refresh() {
  revalidatePath("/advisor");
  revalidatePath("/rules");
  revalidatePath("/quality");
}

/** "Try on 10% of traffic": a split rule for the project, two monitors that judge the new and the current model, and the trial record. */
export async function startTrial(requested: string, currentModel: string, candidate: string, useCase: string): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!ctx.project) return { ok: false, error: "Select a project first." };
  if (![requested, currentModel, candidate].every((m) => MODEL.test(m)) || candidate === currentModel) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data: clash, error: e1 } = await supabase.from("model_rules").select("id").eq("org_id", ctx.org.id).eq("scope", "project").eq("scope_id", ctx.project.id).eq("pattern", requested).eq("enabled", true);
  if (e1) return { ok: false, error: "Could not check the existing rules." };
  if (clash?.length) return { ok: false, error: `This project already has a rule for ${requested}. Change or turn it off on the Model rules page first.` };
  const { data: running } = await supabase.from("canary_trials").select("id").eq("project_id", ctx.project.id).eq("requested", requested).eq("status", "running");
  if (running?.length) return { ok: false, error: `A trial for ${requested} is already running.` };

  const undo: (() => PromiseLike<unknown>)[] = []; // what to remove again if a later step fails
  const fail = async (error: string): Promise<ActionResult> => {
    for (const u of undo.reverse()) await u();
    return { ok: false, error };
  };
  const { data: rule, error: e2 } = await supabase.from("model_rules").insert({
    org_id: ctx.org.id, scope: "project", scope_id: ctx.project.id, pattern: requested, action: "model", target: candidate, priority: 100, enabled: true, split_pct: TRIAL_SPLIT_PCT,
    note: `Trial from Recommendations: ${TRIAL_SPLIT_PCT}% of requests use ${candidate}.`,
  }).select("id").single();
  if (e2 || !rule) return { ok: false, error: "Could not create the rule. Check that the model is available to you." };
  undo.push(() => supabase.from("model_rules").delete().eq("id", rule.id));

  const m = trialMonitors(rule.id, currentModel, candidate);
  const ids: string[] = [];
  for (const input of [m.canary, m.baseline]) {
    const v = validateMonitor(input);
    if (!v.ok) return fail(v.error);
    const { data, error } = await supabase.from("quality_monitors").insert({ ...v.row, org_id: ctx.org.id, project_id: ctx.project.id }).select("id").single();
    if (error || !data) return fail(error?.message?.includes("at most 5 monitors") ? "A trial needs two quality monitors and a project can have at most 5. Remove one on the Quality page first." : "Could not create the quality monitors.");
    undo.push(() => supabase.from("quality_monitors").delete().eq("id", data.id));
    ids.push(data.id);
  }
  const { error: e3 } = await supabase.from("canary_trials").insert({
    org_id: ctx.org.id, project_id: ctx.project.id, rule_id: rule.id, requested, current_model: currentModel, candidate, split_pct: TRIAL_SPLIT_PCT,
    canary_monitor_id: ids[0], baseline_monitor_id: ids[1], note: useCase ? `From the ${useCase} recommendation.` : null,
  });
  if (e3) return fail("Could not record the trial.");
  await supabase.from("model_suggestions").update({ status: "seen" }).eq("project_id", ctx.project.id).eq("requested", requested).eq("option_model", candidate).eq("status", "new");
  refresh();
  return { ok: true, message: `Trial started: ${TRIAL_SPLIT_PCT}% of requests for ${requested} in ${ctx.project.name} now use ${candidate}. Two quality monitors judge both models; check back in a week. Judging needs stored request bodies (Settings).` };
}

async function finish(id: string, outcome: "applied" | "discarded"): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!UUID.test(id)) return { ok: false, error: "Unknown trial." };
  const supabase = await createClient();
  const { data: t } = await supabase.from("canary_trials").select("id, rule_id, requested, candidate, canary_monitor_id, baseline_monitor_id, status").eq("id", id).eq("org_id", ctx.org.id).single();
  if (!t) return { ok: false, error: "Unknown trial." };
  if (t.status !== "running") return { ok: false, error: "This trial has already ended." };
  // close the record first: it is the single source of truth, and a half-finished clean-up below can be repeated by hand
  const { data: done, error } = await supabase.from("canary_trials").update({ status: outcome, ended_at: new Date().toISOString() }).eq("id", id).eq("status", "running").select("id");
  if (error || !done?.length) return { ok: false, error: "Could not end the trial." };
  if (t.rule_id) {
    if (outcome === "applied") await supabase.from("model_rules").update({ split_pct: 100, note: `Applied after a trial: every request for ${t.requested} uses ${t.candidate}.` }).eq("id", t.rule_id);
    else await supabase.from("model_rules").delete().eq("id", t.rule_id);
  }
  const mons = [t.canary_monitor_id, t.baseline_monitor_id].filter((x): x is string => !!x);
  if (mons.length) await supabase.from("quality_monitors").update({ enabled: false }).in("id", mons);
  if (outcome === "applied") await supabase.from("model_suggestions").update({ status: "applied" }).eq("project_id", ctx.project?.id ?? "").eq("requested", t.requested).eq("option_model", t.candidate);
  refresh();
  return { ok: true, message: outcome === "applied"
    ? `Applied: every request for ${t.requested} now uses ${t.candidate}. The trial's monitors were paused; delete them on the Quality page if you do not need them.`
    : `Discarded: ${t.requested} goes back to what it was. The trial's rule was deleted and its monitors paused.` };
}

export async function applyTrial(id: string): Promise<ActionResult> {
  return finish(id, "applied");
}
export async function discardTrial(id: string): Promise<ActionResult> {
  return finish(id, "discarded");
}

/** Dismiss one weekly suggestion, or mark every new one of the project as seen. */
export async function setSuggestionStatus(target: { useCase: string; model: string; optionModel: string } | null, status: "seen" | "dismissed"): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!ctx.project) return { ok: false, error: "Select a project first." };
  const supabase = await createClient();
  let q = supabase.from("model_suggestions").update({ status }).eq("org_id", ctx.org.id).eq("project_id", ctx.project.id);
  q = target ? q.eq("use_case", target.useCase).eq("model", target.model).eq("option_model", target.optionModel).in("status", ["new", "seen"]) : q.eq("status", "new");
  const { error } = await q;
  if (error) return { ok: false, error: "Could not update the suggestions." };
  refresh();
  return { ok: true, message: status === "dismissed" ? "Dismissed. It stays hidden unless it stops holding and is found again later." : "Marked as seen." };
}
