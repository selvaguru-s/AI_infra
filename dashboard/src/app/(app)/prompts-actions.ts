"use server";

// Module 3.7c: prompt editor actions. The org and project come from the verified session; RLS and the triggers from
// migration 25 (immutable versions, database-numbered, same-org guards) re-check every write.

import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import { validateMessages, type PromptMessage } from "@/lib/prompts";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LABEL = /^[a-z0-9][a-z0-9_-]{0,30}$/;
const MODEL = /^[a-z0-9@._:/-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type VersionInput = { messages: PromptMessage[]; defaultModel: string; temperature: string; maxTokens: string; note: string };
export type PromptResult = { ok: true; message: string; slug?: string; version?: number } | { ok: false; error: string };

function params(i: VersionInput): { value: Record<string, number>; error?: string } {
  const value: Record<string, number> = {};
  if (i.temperature.trim() !== "") {
    const t = Number(i.temperature);
    if (!Number.isFinite(t) || t < 0 || t > 2) return { value, error: "Temperature must be between 0 and 2." };
    value.temperature = t;
  }
  if (i.maxTokens.trim() !== "") {
    const m = Number(i.maxTokens);
    if (!Number.isInteger(m) || m < 1 || m > 200_000) return { value, error: "Maximum reply length must be a whole number of tokens (1 or more)." };
    value.max_tokens = m;
  }
  return { value };
}

function checkVersion(i: VersionInput): string | null {
  const bad = validateMessages(i.messages);
  if (bad) return bad;
  if (i.defaultModel && !MODEL.test(i.defaultModel)) return "Choose a valid default model.";
  if (i.note.length > 500) return "Note: up to 500 characters.";
  return params(i).error ?? null;
}

async function writer() {
  const ctx = await requireCap("logs.view");
  if (!can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can change prompts." } as const;
  if (!ctx.project) return { ok: false, error: "Select a project first." } as const;
  return { ok: true, ctx, project: ctx.project } as const;
}

function dbMessage(m: string | undefined, fallback: string): string {
  if (m?.includes("prompts_project_id_slug_key")) return "A prompt with this name already exists in this project.";
  return fallback;
}

export async function createPrompt(slugIn: string, description: string, input: VersionInput): Promise<PromptResult> {
  const w = await writer();
  if (!w.ok) return { ok: false, error: w.error };
  const slug = slugIn.trim().toLowerCase();
  if (!SLUG.test(slug)) return { ok: false, error: "Name: lowercase letters, numbers, - and _ (start with a letter or number), up to 63 characters." };
  if (description.length > 500) return { ok: false, error: "Description: up to 500 characters." };
  const bad = checkVersion(input);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { data: p, error } = await supabase.from("prompts").insert({ org_id: w.ctx.org.id, project_id: w.project.id, slug, description: description.trim() || null }).select("id").single();
  if (error || !p) return { ok: false, error: dbMessage(error?.message, "Could not create the prompt.") };
  const { data: v, error: e2 } = await supabase.from("prompt_versions").insert({
    org_id: w.ctx.org.id, prompt_id: p.id, version: 1, messages: input.messages, default_model: input.defaultModel || null, params: params(input).value, note: input.note.trim() || null,
  }).select("id, version").single();
  if (e2 || !v) {
    await supabase.from("prompts").delete().eq("id", p.id); // no half-created prompt without a version
    return { ok: false, error: "Could not save the first version." };
  }
  // the first version goes to production, so a request that names only the prompt works straight away
  await supabase.from("prompt_labels").insert({ org_id: w.ctx.org.id, prompt_id: p.id, label: "production", version_id: v.id });
  revalidatePath("/prompts");
  return { ok: true, message: `Prompt ${slug} created (v1 is in production).`, slug, version: 1 };
}

export async function addVersion(promptId: string, input: VersionInput): Promise<PromptResult> {
  const w = await writer();
  if (!w.ok) return { ok: false, error: w.error };
  if (!UUID.test(promptId)) return { ok: false, error: "Unknown prompt." };
  const bad = checkVersion(input);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { data, error } = await supabase.from("prompt_versions").insert({
    org_id: w.ctx.org.id, prompt_id: promptId, version: 1, messages: input.messages, default_model: input.defaultModel || null, params: params(input).value, note: input.note.trim() || null,
  }).select("version").single();
  if (error || !data) return { ok: false, error: "Could not save the new version." };
  revalidatePath("/prompts", "layout");
  return { ok: true, message: `Saved as v${data.version}. It is not live until you point a label at it.`, version: data.version };
}

/** Points a label (production, staging, ...) at a version: promote and rollback are the same action. */
export async function setLabel(promptId: string, label: string, versionId: string): Promise<PromptResult> {
  const w = await writer();
  if (!w.ok) return { ok: false, error: w.error };
  const name = label.trim().toLowerCase();
  if (!UUID.test(promptId) || !UUID.test(versionId)) return { ok: false, error: "Unknown prompt or version." };
  if (!LABEL.test(name)) return { ok: false, error: "Label: lowercase letters, numbers, - and _, up to 31 characters." };
  const supabase = await createClient();
  const { data: ver } = await supabase.from("prompt_versions").select("version").eq("id", versionId).eq("prompt_id", promptId).maybeSingle();
  if (!ver) return { ok: false, error: "That version does not exist." };
  const { data: existing } = await supabase.from("prompt_labels").select("id").eq("prompt_id", promptId).eq("label", name).maybeSingle();
  const { error } = existing
    ? await supabase.from("prompt_labels").update({ version_id: versionId }).eq("id", existing.id)
    : await supabase.from("prompt_labels").insert({ org_id: w.ctx.org.id, prompt_id: promptId, label: name, version_id: versionId });
  if (error) return { ok: false, error: "Could not move the label." };
  revalidatePath("/prompts", "layout");
  return { ok: true, message: `Label ${name} now points at v${ver.version}. Requests follow within about 30 seconds.`, version: ver.version };
}

export async function deleteLabel(labelId: string): Promise<PromptResult> {
  const w = await writer();
  if (!w.ok) return { ok: false, error: w.error };
  if (!UUID.test(labelId)) return { ok: false, error: "Unknown label." };
  const supabase = await createClient();
  const { error } = await supabase.from("prompt_labels").delete().eq("id", labelId).eq("org_id", w.ctx.org.id);
  if (error) return { ok: false, error: "Could not remove the label." };
  revalidatePath("/prompts", "layout");
  return { ok: true, message: "Label removed." };
}

export async function deletePrompt(promptId: string): Promise<PromptResult> {
  const w = await writer();
  if (!w.ok) return { ok: false, error: w.error };
  if (!UUID.test(promptId)) return { ok: false, error: "Unknown prompt." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("prompts").delete().eq("id", promptId).eq("org_id", w.ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not delete the prompt." };
  revalidatePath("/prompts");
  return { ok: true, message: "Prompt deleted with all its versions." };
}
