import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { validateMonitor } from "@/lib/quality-math";
import { trialMonitors } from "@/lib/trial-math";

// A trial = a split rule (3.14b-1) + two quality monitors + a record. Shared by "Try on 10% of traffic" (Recommendations) and by the rollout of an own model (F15).
// Every step runs as the signed-in user, so row-level security applies; if a later step fails, what was made before it is removed again.

export type NewTrial = { orgId: string; projectId: string; requested: string; currentModel: string; candidate: string; pct: number; ruleNote: string; trialNote: string | null; priority?: number };

export async function createTrial(supabase: SupabaseClient, t: NewTrial): Promise<{ ok: true } | { ok: false; error: string }> {
  const undo: (() => PromiseLike<unknown>)[] = []; // what to remove again if a later step fails
  const fail = async (error: string): Promise<{ ok: false; error: string }> => {
    for (const u of undo.reverse()) await u();
    return { ok: false, error };
  };
  const { data: rule, error: e2 } = await supabase.from("model_rules").insert({
    org_id: t.orgId, scope: "project", scope_id: t.projectId, pattern: t.requested, action: "model", target: t.candidate, priority: t.priority ?? 100, enabled: true, split_pct: t.pct, note: t.ruleNote,
  }).select("id").single();
  if (e2 || !rule) return { ok: false, error: "Could not create the rule. Check that the model is available to you." };
  undo.push(() => supabase.from("model_rules").delete().eq("id", rule.id));

  const m = trialMonitors(rule.id, t.currentModel, t.candidate);
  const ids: string[] = [];
  for (const input of [m.canary, m.baseline]) {
    const v = validateMonitor(input);
    if (!v.ok) return fail(v.error);
    const { data, error } = await supabase.from("quality_monitors").insert({ ...v.row, org_id: t.orgId, project_id: t.projectId }).select("id").single();
    if (error || !data) return fail(error?.message?.includes("at most 5 monitors") ? "A trial needs two quality monitors and a project can have at most 5. Remove one on the Quality page first." : "Could not create the quality monitors.");
    undo.push(() => supabase.from("quality_monitors").delete().eq("id", data.id));
    ids.push(data.id);
  }
  const { error: e3 } = await supabase.from("canary_trials").insert({
    org_id: t.orgId, project_id: t.projectId, rule_id: rule.id, requested: t.requested, current_model: t.currentModel, candidate: t.candidate, split_pct: t.pct,
    canary_monitor_id: ids[0], baseline_monitor_id: ids[1], note: t.trialNote,
  });
  if (e3) return fail("Could not record the trial.");
  return { ok: true };
}
