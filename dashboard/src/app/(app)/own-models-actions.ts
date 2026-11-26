"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { ownModelFormProblem, type OwnModelForm } from "@/lib/own-models";
import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "./actions";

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
