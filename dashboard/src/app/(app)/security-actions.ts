"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "./actions";

/**
 * Save the organization's baseline ("org") or the current project's own settings ("project") for the security guardrails (Phase 4, G3).
 * The database function checks that the caller is an owner or admin and that every part of the policy is allowed (it answers a plain
 * sentence when not). A project may be stricter than the organization, never looser: the database merges the two, so even a looser
 * project setting cannot lower the baseline. The gateway sees a change when its key cache refreshes (within a minute).
 */
export async function saveSecurityPolicy(scope: "org" | "project", policy: unknown): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (scope !== "org" && scope !== "project") return { ok: false, error: "Choose the organization or a project." };
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return { ok: false, error: "The settings could not be read. Reload the page and try again." };
  if (scope === "project" && (!ctx.project || !can(ctx.role, "projects.manage"))) return { ok: false, error: "Select a project first (owners and admins only)." };
  const supabase = await createClient();
  const { error } = scope === "org"
    ? await supabase.rpc("set_org_security_policy", { p_org: ctx.org.id, p_policy: policy })
    : await supabase.rpc("set_project_security_policy", { p_project: ctx.project!.id, p_policy: policy });
  if (error) {
    if (error.code === "42501") return { ok: false, error: "Only owners and admins can change this." };
    if (error.code === "22023") return { ok: false, error: error.message || "Those settings are not allowed." };
    return { ok: false, error: "Could not save this. Try again." };
  }
  revalidatePath("/security");
  return { ok: true, message: "Saved. Gateways pick up the change within a minute." };
}
