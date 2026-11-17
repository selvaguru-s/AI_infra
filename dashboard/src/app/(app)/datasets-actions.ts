"use server";

// Module 3.8a: dataset actions (the pages arrive in 3.8b). The org and project come from the verified session; RLS and the
// guards from migration 26 (frozen datasets, same-org checks) re-check every write.

import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { parseDatasetFilter, type SampledItem } from "@/lib/dataset-filter";
import { parseJsonl, type LineError } from "@/lib/datasets";
import { saveDataset, sampleFromLogs } from "@/lib/dataset-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type DatasetResult = { ok: true; message: string; datasetId?: string; count?: number } | { ok: false; error: string; lineErrors?: LineError[] };

async function writer() {
  const ctx = await requireCap("logs.view");
  if (!can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can change datasets." } as const;
  if (!ctx.project) return { ok: false, error: "Select a project first." } as const;
  return { ok: true, ctx, project: ctx.project } as const;
}

/** Samples stored requests of the current project into a new dataset (filter: model, tag, dates, status, feedback, size). */
export async function createDatasetFromLogs(nameIn: string, filterInput: unknown): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  const name = nameIn.trim();
  if (name.length < 1 || name.length > 100) return { ok: false, error: "Name: 1 to 100 characters." };
  const parsed = parseDatasetFilter(filterInput);
  if (!parsed.ok) return parsed;
  const f = parsed.filter;
  const supabase = await createClient();
  const { data: org } = await supabase.from("orgs").select("store_bodies").eq("id", w.ctx.org.id).single();
  if (!org?.store_bodies) {
    return { ok: false, error: "Prompts and answers are not being stored. Turn on “Store prompt and response bodies” in Settings, let some traffic through, then try again." };
  }
  let feedbackIds: string[] | null = null;
  if (f.feedback !== "any") {
    const { data: fb } = await supabase.from("feedback").select("request_id").eq("project_id", w.project.id).eq("rating", f.feedback === "up" ? 1 : -1).order("created_at", { ascending: false }).limit(5000);
    feedbackIds = [...new Set((fb ?? []).map((r) => r.request_id as string))];
  }
  let sample;
  try {
    sample = await sampleFromLogs(w.ctx.org.id, w.project.id, f, feedbackIds);
  } catch {
    return { ok: false, error: "The analytics store is not reachable right now. Try again in a moment." };
  }
  if (sample.items.length === 0) {
    return { ok: false, error: "No stored requests matched. Check the filters (dates, model, status) and that bodies were stored while that traffic ran." };
  }
  const saved = await saveDataset(supabase, { orgId: w.ctx.org.id, projectId: w.project.id, name, source: { kind: "logs", ...f }, items: sample.items });
  if (!saved.ok) return saved;
  revalidatePath("/datasets");
  const note = sample.skipped > 0 ? ` (${sample.skipped} request${sample.skipped === 1 ? "" : "s"} skipped: not plain text chat)` : "";
  return { ok: true, message: `Dataset “${name}” created with ${saved.count} item${saved.count === 1 ? "" : "s"}${note}.`, datasetId: saved.datasetId, count: saved.count };
}

/** An editable copy under the next version number (a frozen dataset cannot be edited, so this is how it changes). */
export async function newDatasetVersion(datasetId: string): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(datasetId)) return { ok: false, error: "Unknown dataset." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("dataset_new_version", { p_dataset: datasetId });
  if (error || !data) return { ok: false, error: "Could not make a new version." };
  revalidatePath("/datasets");
  return { ok: true, message: "New version created.", datasetId: data as string };
}

export async function deleteDataset(datasetId: string): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(datasetId)) return { ok: false, error: "Unknown dataset." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("datasets").delete().eq("id", datasetId).eq("org_id", w.ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not delete the dataset." };
  revalidatePath("/datasets");
  return { ok: true, message: "Dataset deleted." };
}

function nameError(nameIn: string): string | null {
  const name = nameIn.trim();
  return name.length < 1 || name.length > 100 ? "Name: 1 to 100 characters." : null;
}

/** Creates a dataset from a JSONL file's text. All or nothing: if any line is wrong, nothing is created and every problem is listed. */
export async function createDatasetFromUpload(nameIn: string, text: string): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  const bad = nameError(nameIn);
  if (bad) return { ok: false, error: bad };
  const parsed = parseJsonl(text);
  if (parsed.errors.length > 0) {
    return { ok: false, error: `${parsed.errors.length >= 50 ? "50 or more" : parsed.errors.length} line${parsed.errors.length === 1 ? "" : "s"} could not be read. Nothing was created.`, lineErrors: parsed.errors };
  }
  if (parsed.items.length === 0) return { ok: false, error: "The file has no test cases." };
  const supabase = await createClient();
  const saved = await saveDataset(supabase, {
    orgId: w.ctx.org.id, projectId: w.project.id, name: nameIn.trim(), source: { kind: "upload" },
    items: parsed.items.map((i) => ({ input_messages: i.input_messages, original_answer: i.original_answer, expected_answer: i.expected_answer, label: i.label, source_request_id: null })),
  });
  if (!saved.ok) return saved;
  revalidatePath("/datasets");
  return { ok: true, message: `Dataset “${nameIn.trim()}” created with ${saved.count} item${saved.count === 1 ? "" : "s"}.`, datasetId: saved.datasetId, count: saved.count };
}

function itemError(message: string | undefined): string {
  if (message?.includes("frozen")) return "This dataset is frozen because an evaluation used it. Make a new version to change it.";
  return "Could not save the change.";
}

export type ItemPatch = { expected_answer?: string | null; label?: string | null; included?: boolean };

export async function updateItem(itemId: string, patch: ItemPatch): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(itemId)) return { ok: false, error: "Unknown item." };
  const row: Record<string, unknown> = {};
  if (patch.expected_answer !== undefined) {
    const v = patch.expected_answer === null || patch.expected_answer.trim() === "" ? null : patch.expected_answer;
    if (v !== null && v.length > 100_000) return { ok: false, error: "Expected answer: up to 100,000 characters." };
    row.expected_answer = v;
  }
  if (patch.label !== undefined) {
    const v = patch.label === null || patch.label.trim() === "" ? null : patch.label.trim();
    if (v !== null && v.length > 100) return { ok: false, error: "Label: up to 100 characters." };
    row.label = v;
  }
  if (patch.included !== undefined) row.included = !!patch.included;
  if (Object.keys(row).length === 0) return { ok: false, error: "Nothing to change." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("dataset_items").update(row).eq("id", itemId).eq("org_id", w.ctx.org.id).select("id");
  if (error) return { ok: false, error: itemError(error.message) };
  if (!data?.length) return { ok: false, error: "Could not find that item." };
  revalidatePath("/datasets", "layout");
  return { ok: true, message: "Saved." };
}

export async function deleteItem(itemId: string): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(itemId)) return { ok: false, error: "Unknown item." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("dataset_items").delete().eq("id", itemId).eq("org_id", w.ctx.org.id).select("id");
  if (error) return { ok: false, error: itemError(error.message) };
  if (!data?.length) return { ok: false, error: "Could not find that item." };
  revalidatePath("/datasets", "layout");
  return { ok: true, message: "Item removed." };
}

/** "Save as dataset item" from Compare: the prompt that was sent and the answer one model gave. */
export async function addItemToDataset(datasetId: string, system: string, prompt: string, answer: string): Promise<DatasetResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(datasetId)) return { ok: false, error: "Choose a dataset." };
  if (prompt.trim() === "") return { ok: false, error: "There is no prompt to save." };
  if (prompt.length > 20_000 || system.length > 5_000 || answer.length > 100_000) return { ok: false, error: "That prompt or answer is too long to save." };
  const supabase = await createClient();
  const { data: d } = await supabase.from("datasets").select("name, version, frozen, project_id").eq("id", datasetId).eq("org_id", w.ctx.org.id).maybeSingle();
  if (!d || d.project_id !== w.project.id) return { ok: false, error: "Choose a dataset of this project." };
  if (d.frozen) return { ok: false, error: "That dataset is frozen. Pick another or make a new version first." };
  const messages = [...(system.trim() ? [{ role: "system", content: system.trim() }] : []), { role: "user", content: prompt }];
  const { error } = await supabase.from("dataset_items").insert({ org_id: w.ctx.org.id, dataset_id: datasetId, input_messages: messages, original_answer: answer || null });
  if (error) return { ok: false, error: itemError(error.message) };
  revalidatePath("/datasets", "layout");
  return { ok: true, message: `Saved to “${d.name}” v${d.version}.` };
}
