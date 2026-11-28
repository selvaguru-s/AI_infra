"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { ownModelFormProblem, type OwnModelForm } from "@/lib/own-models";
import { createClient } from "@/lib/supabase/server";
import { createTrial } from "@/lib/trial-create";
import { parseTrainingJsonl } from "@/lib/training-upload";
import { isSiblingModel, ROLLOUT_STEPS, rolloutDoneMessage, rolloutPriority, type Rollout } from "@/lib/own-models";
import type { ActionResult } from "./actions";
import { applyTrial } from "./trial-actions";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The database refuses in plain words (22023 / P0001 / 42501); anything else stays generic. */
function why(error: { message?: string; code?: string } | null, fallback: string): { ok: false; error: string } {
  const known = ["22023", "P0001", "42501", "23514"];
  return { ok: false, error: error?.code && known.includes(error.code) && error.message ? error.message : fallback };
}

/** Ask for an own model. The org and the project come from the session; the database checks the role, the dataset and the base model. */
export async function submitOwnModelRequest(form: OwnModelForm): Promise<ActionResult & { id?: string }> {
  const ctx = await requireCap("logs.view");
  if (!ctx.project || !can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can ask for an own model. Select a project first." };
  const problem = ownModelFormProblem(form);
  if (problem) return { ok: false, error: problem };
  if (!UUID.test(form.datasetId) || !UUID.test(form.baseId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("request_own_model", {
    p_project: ctx.project.id, p_name: form.name.trim(), p_dataset: form.datasetId, p_base: form.baseId, p_source: form.sourceModel, p_goal: form.goal, p_note: form.note.trim() || null,
  });
  if (error) return why(error, "Could not send the request. Try again.");
  revalidatePath("/own-models");
  return { ok: true, id: data as string, message: "Request sent. We will look at your dataset and send you a price." };
}

/**
 * Own file as a TRAINING dataset (F22). The text is read again here (the browser's check is not trusted) and the database function checks the role,
 * makes the dataset, holds back a part for testing and writes the report. All or nothing.
 */
export async function createTrainingUpload(nameIn: string, fileName: string, text: string): Promise<(ActionResult & { datasetId?: string; lineErrors?: { line: number; message: string }[] })> {
  const ctx = await requireCap("logs.view");
  if (!ctx.project || !can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can add training data. Select a project first." };
  const name = nameIn.trim();
  if (name.length < 1 || name.length > 100) return { ok: false, error: "Name: 1 to 100 characters." };
  const parsed = parseTrainingJsonl(text);
  if (parsed.errors.length > 0) return { ok: false, error: `${parsed.errors.length >= 50 ? "50 or more" : parsed.errors.length} problem${parsed.errors.length === 1 ? "" : "s"} in the file. Nothing was created.`, lineErrors: parsed.errors };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("create_training_upload", { p_project: ctx.project.id, p_name: name, p_file_name: fileName.slice(0, 200), p_items: parsed.items });
  if (error) return error.code === "23505" ? { ok: false, error: "A dataset with this name already exists in this project. Choose another name." } : why(error, "Could not save the file. Nothing was created.");
  revalidatePath("/own-models/new");
  revalidatePath("/datasets");
  return { ok: true, datasetId: data as string, message: `Added “${name}” with ${parsed.items.length.toLocaleString("en-US")} examples.` };
}

/** Accept the price (owners and admins). */
export async function acceptOwnModelQuote(id: string): Promise<ActionResult> {
  await requireCap("logs.view");
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("own_model_accept_quote", { p_request: id });
  if (error) return why(error, "Could not accept the price. Try again.");
  revalidatePath("/own-models");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "Price accepted. We will start training soon." };
}

/** Cancel a request before training starts. */
export async function cancelOwnModelRequest(id: string, note: string): Promise<ActionResult> {
  await requireCap("logs.view");
  if (!UUID.test(id) || note.length > 1000) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("own_model_cancel", { p_request: id, p_note: note.trim() || null });
  if (error) return why(error, "Could not cancel. Try again.");
  revalidatePath("/own-models");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "Request cancelled." };
}

/**
 * Rollout of a live own model (F15). It is the canary machinery that already exists: a split rule that sends a share of the requests for the replaced model's name
 * to the own model, plus two quality monitors that judge both. 5% or 25% starts it (or moves it), 100% applies it, and stopOwnModelRollout puts everything back.
 * The state (what is running now) is read from the database, never from the page.
 */
export async function setOwnModelRollout(id: string, pct: number): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!UUID.test(id) || !ROLLOUT_STEPS.includes(pct)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data: r } = await supabase.from("own_model_requests").select("id, project_id, name, version, source_model, status, model_id").eq("id", id).eq("org_id", ctx.org.id).maybeSingle();
  if (!r || r.status !== "live" || !r.model_id) return { ok: false, error: "Only a model that is live can be rolled out." };
  const { data: roData, error: roErr } = await supabase.rpc("own_model_rollout", { p_request: id });
  const ro = roData as Rollout | null;
  if (roErr || !ro?.model) return { ok: false, error: "Could not read the rollout. Try again." };
  const model = ro.model;
  const done = (message: string): ActionResult => { revalidatePath(`/own-models/${id}`); revalidatePath("/rules"); revalidatePath("/advisor"); revalidatePath("/quality"); return { ok: true, message }; };

  if (ro.state === "rules") return { ok: false, error: `A rule you made on the Model rules page already sends requests to ${model}. Change or remove it there first.` };
  if (pct === 100) {
    if (ro.state === "full") return { ok: false, error: `Every request for ${ro.requested} already goes to ${model}.` };
    if (ro.state !== "running" || !ro.trial_id) return { ok: false, error: "Start with 5% or 25% first, so you can see how it does before everything moves." };
    const res = await applyTrial(ro.trial_id);
    return res.ok ? done(rolloutDoneMessage(100, ro.requested, model)) : res;
  }
  if (ro.state === "full") return { ok: false, error: `Every request for ${ro.requested} already goes to ${model}. Roll back first if you want to start again with a share.` };
  if (ro.state === "running" || ro.state === "paused") {
    if (!ro.rule_id || !ro.trial_id) return { ok: false, error: "Could not find the rollout rule. Roll back and start again." };
    const { error: e1 } = await supabase.from("model_rules").update({ split_pct: pct, enabled: true }).eq("id", ro.rule_id);
    if (e1) return { ok: false, error: "Could not change the share. Try again." };
    await supabase.from("canary_trials").update({ split_pct: pct }).eq("id", ro.trial_id);
    return done(rolloutDoneMessage(pct, ro.requested, model));
  }
  // none: a trial that is still "running" but whose rule was deleted by hand would block a new one; close it first
  const { data: running } = await supabase.from("canary_trials").select("id, rule_id, canary_monitor_id, baseline_monitor_id").eq("project_id", r.project_id).eq("requested", r.source_model).eq("status", "running");
  for (const t of running ?? []) {
    if (t.rule_id) return { ok: false, error: `A trial for ${r.source_model} is already running on the Recommendations page. Apply or discard it first.` };
    await supabase.from("canary_trials").update({ status: "discarded", ended_at: new Date().toISOString(), note: "Closed: its rule was deleted." }).eq("id", t.id);
    const mons = [t.canary_monitor_id, t.baseline_monitor_id].filter((x): x is string => !!x);
    if (mons.length) await supabase.from("quality_monitors").update({ enabled: false }).in("id", mons);
  }
  // an older version of this model may already serve the requests through its own rule: that is not a clash, the new version's rule goes ahead of it (lower priority number),
  // takes its share first, and the rest falls through to the older version. Any other rule for this name is a clash.
  const { data: rules } = await supabase.from("model_rules").select("id, target, split_pct").eq("org_id", ctx.org.id).eq("scope", "project").eq("scope_id", r.project_id).eq("pattern", r.source_model).eq("enabled", true);
  const clash = (rules ?? []).filter((x) => !(x.target && isSiblingModel(x.target, r.name, model)));
  if (clash.length) return { ok: false, error: `This project already has a rule for ${r.source_model}. Change or turn it off on the Model rules page first.` };
  const older = (rules ?? []).find((x) => x.target && isSiblingModel(x.target, r.name, model) && x.split_pct === 100);
  const made = await createTrial(supabase, { orgId: ctx.org.id, projectId: r.project_id, requested: r.source_model, currentModel: older?.target ?? r.source_model, candidate: model, pct, priority: rolloutPriority(r.version),
    ruleNote: `Rollout of ${model}: ${pct}% of requests use it.`, trialNote: `Rollout of the own model ${r.name}${r.version > 1 ? `, version ${r.version}` : ""}.` });
  if (!made.ok) return made;
  return done(rolloutDoneMessage(pct, r.source_model, model, older?.target ?? undefined));
}

/** Roll back: every rule that sends requests to the model is deleted and the trial is closed. Takes effect when the gateway refreshes its key cache (about a minute). */
export async function stopOwnModelRollout(id: string): Promise<ActionResult> {
  await requireCap("keys.manage");
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("own_model_rollout_stop", { p_request: id });
  if (error) return why(error, "Could not roll back. Try again.");
  revalidatePath(`/own-models/${id}`); revalidatePath("/rules"); revalidatePath("/advisor"); revalidatePath("/quality");
  return { ok: true, message: "Rolled back. Requests go back to the model they used before within about a minute." };
}

/** Ask for a new version of a live or retired model. The name, base model, replaced model and goal are copied; the dataset and a note come from the customer. The database checks the role and the dataset. */
export async function requestOwnModelVersion(parentId: string, datasetId: string, note: string): Promise<ActionResult & { id?: string }> {
  const ctx = await requireCap("logs.view");
  if (!can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can ask for a new version." };
  if (!UUID.test(parentId) || !UUID.test(datasetId)) return { ok: false, error: "Choose a training dataset." };
  if (note.length > 1000) return { ok: false, error: "The note can be up to 1,000 characters." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("request_own_model_version", { p_parent: parentId, p_dataset: datasetId, p_note: note.trim() || null });
  if (error) return why(error, "Could not send the request. Try again.");
  revalidatePath("/own-models");
  return { ok: true, id: data as string, message: "Request sent. We will look at your dataset and send you a price." };
}
