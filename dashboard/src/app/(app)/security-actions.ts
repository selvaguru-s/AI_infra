"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import { judgeProblem } from "@/lib/security-judge";
import { buildConfig, ruleProblem, schemaProblem, type RuleInput } from "@/lib/security-rules";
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Add or change a topic or keyword rule (Phase 4, G13a). scope "org" = the whole organization, "project" = the current project only.
 * The database function checks the caller is an owner or admin and re-checks every limit; it answers a plain sentence when a rule is not allowed.
 */
export async function saveSecurityRule(scope: "org" | "project", ruleId: string | null, input: RuleInput): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (scope !== "org" && scope !== "project") return { ok: false, error: "Choose the organization or a project." };
  if (ruleId !== null && !UUID_RE.test(ruleId)) return { ok: false, error: "Invalid request." };
  if (scope === "project" && (!ctx.project || !can(ctx.role, "projects.manage"))) return { ok: false, error: "Select a project first (owners and admins only)." };
  const problem = ruleProblem(input);
  if (problem) return { ok: false, error: problem };
  const supabase = await createClient();
  const { error } = await supabase.rpc("save_security_rule", {
    p_org: ctx.org.id, p_project: scope === "project" ? ctx.project!.id : null, p_id: ruleId, p_name: input.name.trim(), p_enabled: input.enabled, p_config: buildConfig(input),
  });
  if (error) {
    if (error.code === "42501") return { ok: false, error: "Only owners and admins can change rules." };
    if (error.code === "22023") return { ok: false, error: error.message || "That rule is not allowed." };
    return { ok: false, error: "Could not save the rule. Try again." };
  }
  revalidatePath("/security");
  return { ok: true, message: "Rule saved. Gateways pick it up within a minute." };
}

/** Delete a rule (owners and admins). */
export async function deleteSecurityRule(ruleId: string): Promise<ActionResult> {
  await requireCap("org.settings");
  if (!UUID_RE.test(ruleId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("delete_security_rule", { p_id: ruleId });
  if (error) return { ok: false, error: error.code === "42501" ? "Only owners and admins can delete rules." : "Could not delete the rule. Try again." };
  revalidatePath("/security");
  return { ok: true, message: "Rule deleted." };
}

/**
 * Set, change, switch on or off the output JSON schema of the CURRENT project (Phase 4, G13b). The database checks the caller is an owner or admin and that
 * every keyword is one the gateway understands; it answers a plain sentence when not.
 */
export async function saveOutputSchema(enabled: boolean, text: string): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  const problem = schemaProblem(text);
  if (problem) return { ok: false, error: problem };
  const supabase = await createClient();
  const { error } = await supabase.rpc("save_output_schema", { p_project: ctx.project.id, p_enabled: enabled, p_schema: JSON.parse(text) });
  if (error) {
    if (error.code === "42501") return { ok: false, error: "Only owners and admins can change this." };
    if (error.code === "22023") return { ok: false, error: error.message || "That schema is not allowed." };
    return { ok: false, error: "Could not save the schema. Try again." };
  }
  revalidatePath("/security");
  return { ok: true, message: enabled ? "Saved. Gateways pick it up within a minute." : "Saved, and switched off." };
}

/** Remove the output JSON schema of the CURRENT project (Phase 4, G13b). */
export async function removeOutputSchema(): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  const supabase = await createClient();
  const { data } = await supabase.from("security_rules").select("id").eq("project_id", ctx.project.id).eq("kind", "schema").maybeSingle();
  if (!data) return { ok: true, message: "There is no schema to remove." };
  const { error } = await supabase.rpc("delete_security_rule", { p_id: (data as { id: string }).id });
  if (error) return { ok: false, error: error.code === "42501" ? "Only owners and admins can change this." : "Could not remove the schema. Try again." };
  revalidatePath("/security");
  return { ok: true, message: "The schema was removed." };
}

/**
 * Switch the grey-zone second opinion on or off for the organization and set its daily budget (Phase 4, G18). The database checks the caller is an owner or
 * admin. When on, a short chunk of text that a model guardrail was unsure about is read by a chat model through your own key, billed to your credit.
 */
export async function saveSecurityJudge(enabled: boolean, budgetUsd: string, model: string): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  const problem = judgeProblem(budgetUsd, model);
  if (problem) return { ok: false, error: problem };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_security_judge", { p_org: ctx.org.id, p_enabled: enabled, p_budget: Number(budgetUsd), p_model: model.trim() });
  if (error) {
    if (error.code === "42501") return { ok: false, error: "Only owners and admins can change this." };
    if (error.code === "22023") return { ok: false, error: error.message || "Those settings are not allowed." };
    return { ok: false, error: "Could not save this. Try again." };
  }
  revalidatePath("/security");
  return { ok: true, message: enabled ? "Saved. Gateways pick it up within a minute." : "Saved, and switched off." };
}
