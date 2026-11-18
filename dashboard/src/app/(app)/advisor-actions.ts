"use server";

// Module 3.12b: "Apply" on a recommendation. It creates an ordinary model rule for the project (the same table as /rules), so it can
// be seen, turned off or deleted there. Always a user click (decision D8): nothing is ever switched silently.

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireCap } from "@/lib/data";
import type { ActionResult } from "./actions";

const MODEL = /^[a-z0-9@._:/-]{1,200}$/;

export async function applyRecommendation(requested: string, target: string, note: string): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!ctx.project) return { ok: false, error: "Select a project first." };
  if (!MODEL.test(requested) || !MODEL.test(target) || requested === target) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data: existing, error: e1 } = await supabase.from("model_rules").select("id").eq("org_id", ctx.org.id).eq("scope", "project").eq("scope_id", ctx.project.id).eq("pattern", requested).eq("enabled", true);
  if (e1) return { ok: false, error: "Could not check the existing rules." };
  if (existing?.length) return { ok: false, error: `This project already has a rule for ${requested}. Change it on the Model rules page.` };
  const { error } = await supabase.from("model_rules").insert({
    org_id: ctx.org.id, scope: "project", scope_id: ctx.project.id, pattern: requested, action: "model", target, priority: 100, enabled: true,
    note: `Applied from Recommendations. ${note}`.slice(0, 500),
  });
  if (error) return { ok: false, error: "Could not create the rule. Check that the model is available to you." };
  await supabase.from("model_suggestions").update({ status: "applied" }).eq("project_id", ctx.project.id).eq("requested", requested).eq("option_model", target);
  revalidatePath("/advisor");
  revalidatePath("/rules");
  return { ok: true, message: `Rule created: requests for ${requested} in ${ctx.project.name} now use ${target}. Gateways pick it up within a minute. You can turn it off on the Model rules page.` };
}
