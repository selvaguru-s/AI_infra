"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { TRAINING_TERMS_VERSION } from "@/lib/training-terms";
import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "./actions";

/**
 * Switch training-data collection on or off for the current project (Phase 5, F1). The database function checks that the caller
 * is an owner or admin and that the terms version is the current one; the gateway sees the change when its key cache refreshes.
 */
export async function setTrainingCollection(on: boolean, acceptedTermsVersion: number): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  if (typeof on !== "boolean") return { ok: false, error: "Choose on or off." };
  if (on && acceptedTermsVersion !== TRAINING_TERMS_VERSION) return { ok: false, error: "The data-use note changed. Close this window, open it again and read it before accepting." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_training_collection", { p_project: ctx.project.id, p_on: on, p_terms: acceptedTermsVersion });
  if (error) {
    if (error.code === "42501") return { ok: false, error: "Only owners and admins can change this." };
    if (error.code === "22023") return { ok: false, error: "The data-use note changed. Close this window, open it again and read it before accepting." };
    return { ok: false, error: "Could not save this. Try again." };
  }
  revalidatePath("/settings");
  return { ok: true, message: on ? "Training data collection is on. Gateways pick it up within a minute." : "Training data collection is off. Gateways stop copying within a minute." };
}
