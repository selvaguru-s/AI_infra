"use server";

// Module 3.3d: agents, model rules, default models and the "Why this model?" tester. The org always comes from the
// verified session; RLS and the same-org triggers in the database re-check every write.

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { cascadeToJson, validateCascade, type CascadeForm } from "@/lib/agent-cascade";
import { limitsToJson, validateLimits, type Limits } from "@/lib/agent-limits";
import type { ActionResult } from "./actions";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8086";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODEL = /^[a-z0-9@._:/-]{1,200}$/;
const PATTERN = /^[a-z0-9@*._:/-]{1,200}$/;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MODES = ["default", "specific", "auto"] as const;
const GOALS = ["cost", "balanced", "quality", "speed"] as const;

export type AgentInput = {
  name: string; description: string; projectOnly: boolean; mode: (typeof MODES)[number]; fixedModel: string;
  goal: (typeof GOALS)[number]; locked: boolean; fallbacks: string[]; keyIds: string[];
  limits: Limits; // auto mode only: price caps, latency cap, allowed models (module 3.13c)
  cascade: CascadeForm; // cheap model first (module 3.14a)
};

function dbError(message: string | undefined): string {
  if (!message) return "Could not save.";
  if (message.includes("model_profiles_org_id_name_key")) return "An agent with this name already exists.";
  if (message.includes("another organization") || message.includes("another project")) return "That belongs to another project or organization.";
  return "Could not save. Check the values and try again.";
}

export async function saveAgent(id: string | null, input: AgentInput): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  const name = input.name.trim().toLowerCase();
  if (!SLUG.test(name)) return { ok: false, error: "Name: lowercase letters, numbers, - and _ (start with a letter or number), up to 63 characters." };
  if (!MODES.includes(input.mode) || !GOALS.includes(input.goal)) return { ok: false, error: "Invalid mode or goal." };
  if (input.mode === "specific" && !MODEL.test(input.fixedModel)) return { ok: false, error: "Choose the model this agent uses." };
  if (input.fallbacks.length > 5 || input.fallbacks.some((f) => !MODEL.test(f))) return { ok: false, error: "Up to 5 backup models." };
  const limitsError = input.mode === "auto" ? validateLimits(input.limits) : null;
  if (limitsError) return { ok: false, error: limitsError };
  const cascadeError = validateCascade(input.cascade, input.mode === "specific" ? input.fixedModel : null);
  if (cascadeError) return { ok: false, error: cascadeError };
  if (input.description.length > 500) return { ok: false, error: "Description: up to 500 characters." };
  if (input.projectOnly && !ctx.project) return { ok: false, error: "Select a project first." };
  const row = {
    name, description: input.description.trim() || null, mode: input.mode, fixed_model: input.mode === "specific" ? input.fixedModel : null,
    goal: input.goal, locked: input.locked, fallbacks: input.fallbacks, project_id: input.projectOnly ? ctx.project!.id : null,
    limits: input.mode === "auto" ? limitsToJson(input.limits) : {}, // limits only mean something in auto mode
    cascade: cascadeToJson(input.cascade),
  };
  const supabase = await createClient();
  let agentId = id;
  if (id) {
    if (!UUID.test(id)) return { ok: false, error: "Unknown agent." };
    const { data, error } = await supabase.from("model_profiles").update(row).eq("id", id).eq("org_id", ctx.org.id).select("id");
    if (error || !data?.length) return { ok: false, error: dbError(error?.message) };
  } else {
    const { data, error } = await supabase.from("model_profiles").insert({ ...row, org_id: ctx.org.id }).select("id").single();
    if (error || !data) return { ok: false, error: dbError(error?.message) };
    agentId = data.id;
  }
  // which keys of the current project use this agent
  if (ctx.project && input.keyIds.every((k) => UUID.test(k))) {
    const { error: e1 } = await supabase.from("api_keys").update({ profile_id: null }).eq("project_id", ctx.project.id).eq("profile_id", agentId!)
      .not("id", "in", `(${input.keyIds.length ? input.keyIds.join(",") : "00000000-0000-0000-0000-000000000000"})`);
    const { error: e2 } = input.keyIds.length
      ? await supabase.from("api_keys").update({ profile_id: agentId }).eq("project_id", ctx.project.id).in("id", input.keyIds)
      : { error: null };
    if (e1 || e2) return { ok: false, error: "The agent was saved, but its API keys could not be updated." };
  }
  revalidatePath("/agents");
  return { ok: true, message: id ? "Agent saved. Gateways use the change within a minute." : "Agent created." };
}

export async function deleteAgent(id: string): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!UUID.test(id)) return { ok: false, error: "Unknown agent." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("model_profiles").delete().eq("id", id).eq("org_id", ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not delete the agent." };
  revalidatePath("/agents");
  return { ok: true, message: "Agent deleted. Its keys go back to using the model in the code, and its rules were removed." };
}

export type ModelRuleInput = {
  scope: "org" | "project" | "agent" | "key"; scopeId: string; pattern: string; action: "model" | "default" | "auto";
  target: string; goal: string; priority: number; enabled: boolean; note: string;
  splitPct?: string; // module 3.14b: "" or 100 = every matching request; 1-99 = a canary share (model rules only)
};

export async function saveModelRule(id: string | null, input: ModelRuleInput): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  const pattern = input.pattern.trim().toLowerCase();
  if (!PATTERN.test(pattern)) return { ok: false, error: "Pattern: a model name, with * for any characters (e.g. gpt-4o* or claude-*)." };
  if (!["org", "project", "agent", "key"].includes(input.scope) || (input.scope !== "org" && !UUID.test(input.scopeId))) return { ok: false, error: "Choose where the rule applies." };
  if (!["model", "default", "auto"].includes(input.action)) return { ok: false, error: "Choose what the rule does." };
  if (input.action === "model" && !MODEL.test(input.target)) return { ok: false, error: "Choose the model to use instead." };
  if (input.action === "auto" && !GOALS.includes(input.goal as (typeof GOALS)[number])) return { ok: false, error: "Choose a goal." };
  if (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 10000) return { ok: false, error: "Priority: a whole number from 0 to 10000 (lower runs first)." };
  if (input.note.length > 500) return { ok: false, error: "Note: up to 500 characters." };
  const splitText = (input.splitPct ?? "").trim();
  const split = splitText === "" || input.action !== "model" ? 100 : Number(splitText);
  if (!Number.isInteger(split) || split < 1 || split > 100) return { ok: false, error: "Share of requests: a whole number from 1 to 100." };
  const row = {
    split_pct: split,
    scope: input.scope, scope_id: input.scope === "org" ? null : input.scopeId, pattern, action: input.action,
    target: input.action === "model" ? input.target : null, goal: input.action === "auto" ? input.goal : null,
    priority: input.priority, enabled: input.enabled, note: input.note.trim() || null,
  };
  const supabase = await createClient();
  const q = id
    ? supabase.from("model_rules").update(row).eq("id", id).eq("org_id", ctx.org.id).select("id")
    : supabase.from("model_rules").insert({ ...row, org_id: ctx.org.id }).select("id");
  const { data, error } = await q;
  if (error || !data?.length) return { ok: false, error: dbError(error?.message) };
  revalidatePath("/rules");
  return { ok: true, message: id ? "Rule saved. Gateways use the change within a minute." : "Rule created. Gateways use it within a minute." };
}

export async function toggleModelRule(id: string, enabled: boolean): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!UUID.test(id)) return { ok: false, error: "Unknown rule." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("model_rules").update({ enabled }).eq("id", id).eq("org_id", ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not change the rule." };
  revalidatePath("/rules");
  return { ok: true, message: enabled ? "Rule turned on." : "Rule turned off." };
}

export async function deleteModelRule(id: string): Promise<ActionResult> {
  const ctx = await requireCap("keys.manage");
  if (!UUID.test(id)) return { ok: false, error: "Unknown rule." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("model_rules").delete().eq("id", id).eq("org_id", ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not delete the rule." };
  revalidatePath("/rules");
  return { ok: true, message: "Rule deleted." };
}

/** Org default (owners/admins) and the current project's default + "unknown model -> default" (owners/admins). */
export async function saveDefaultModels(orgDefault: string, projectDefault: string, unknownToDefault: boolean): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if ((orgDefault && !MODEL.test(orgDefault)) || (projectDefault && !MODEL.test(projectDefault))) return { ok: false, error: "Choose models from the list." };
  const supabase = await createClient();
  const { data: o, error: e1 } = await supabase.from("orgs").update({ default_model: orgDefault || null }).eq("id", ctx.org.id).select("id");
  if (e1 || !o?.length) return { ok: false, error: "Only owners and admins can change this." };
  if (ctx.project && can(ctx.role, "projects.manage")) {
    const settings: Record<string, unknown> = { unknown_to_default: unknownToDefault };
    if (projectDefault) settings.default_model = projectDefault;
    const { data: p, error: e2 } = await supabase.from("projects").update({ routing_settings: settings }).eq("id", ctx.project.id).select("id");
    if (e2 || !p?.length) return { ok: false, error: "The organization default was saved, but the project settings were not." };
  }
  revalidatePath("/settings");
  return { ok: true, message: "Default models saved. Gateways use them within a minute." };
}

export type Explanation = {
  decision: { requested: string; model: string; mode: string; goal?: string; agent?: string; rule_id?: string; reason: string; fallbacks?: string[]; steps: { step: string; result: string }[] };
  error: { status: number; code: string; message: string } | null;
  routing?: unknown; // for an auto decision with a sample prompt: the router's candidates and scores (parse with parseRouting)
};

/** "Why this model?": a dry run in the gateway with exactly the logic live requests use. Nothing is sent to a model. */
export async function explainModel(model: string, keyId: string, agent: string, prompt = "", goal = ""): Promise<{ ok: true; result: Explanation } | { ok: false; error: string }> {
  const ctx = await requireCap("logs.view");
  if (!ctx.project) return { ok: false, error: "Select a project first." };
  if (!model.trim() || model.length > 200 || (keyId && !UUID.test(keyId)) || agent.length > 100) return { ok: false, error: "Enter a model name (as your code sends it)." };
  if (prompt.length > 4000) return { ok: false, error: "The sample prompt is limited to 4000 characters." };
  if (goal && !GOALS.includes(goal as (typeof GOALS)[number])) return { ok: false, error: "Choose a goal." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/admin/v1/explain-model`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ org_id: ctx.org.id, project_id: ctx.project.id, key_id: keyId || "", model: model.trim(), agent: agent.trim(), prompt: prompt.trim(), goal }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now." };
  }
  const body = (await res.json().catch(() => null)) as (Explanation & { error?: { message?: string } }) | null;
  if (!res.ok || !body?.decision) return { ok: false, error: (body?.error as { message?: string } | null)?.message ?? "Could not explain this request." };
  return { ok: true, result: body };
}

// ---------------------------------------------------------------- caching (module 3.4c)

export type CacheInput = {
  exactEnabled: boolean; exactTtlMinutes: number; nonzeroTemperature: boolean;
  semanticEnabled: boolean; threshold: number; semanticTtlMinutes: number;
  promptCacheEnabled: boolean;
};

/** The current project's cache settings (projects.cache_settings), read by the gateway with the API key (within a minute). */
export async function saveCacheSettings(input: CacheInput): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  const okInt = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;
  if (!okInt(input.exactTtlMinutes, 1, 7 * 24 * 60)) return { ok: false, error: "Exact cache: keep answers for 1 minute to 7 days." };
  if (!okInt(input.semanticTtlMinutes, 1, 30 * 24 * 60)) return { ok: false, error: "Semantic cache: keep answers for 1 minute to 30 days." };
  if (!(input.threshold >= 0.5 && input.threshold <= 1)) return { ok: false, error: "Similarity must be between 0.50 and 1.00." };
  const settings = {
    exact: { enabled: input.exactEnabled, ttl_seconds: input.exactTtlMinutes * 60, cache_nonzero_temperature: input.nonzeroTemperature },
    semantic: { enabled: input.semanticEnabled, threshold: Math.round(input.threshold * 1000) / 1000, ttl_seconds: input.semanticTtlMinutes * 60 },
    prompt_cache: { enabled: input.promptCacheEnabled },
  };
  const supabase = await createClient();
  const { data, error } = await supabase.from("projects").update({ cache_settings: settings }).eq("id", ctx.project.id).eq("org_id", ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Only owners and admins can change this." };
  revalidatePath("/settings");
  return { ok: true, message: "Cache settings saved. Gateways use them within a minute." };
}
