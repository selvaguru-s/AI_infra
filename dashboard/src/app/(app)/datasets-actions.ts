"use server";

// Module 3.8a: dataset actions (the pages arrive in 3.8b). The org and project come from the verified session; RLS and the
// guards from migration 26 (frozen datasets, same-org checks) re-check every write.

import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { parseDatasetFilter } from "@/lib/dataset-filter";
import { saveDataset, sampleFromLogs } from "@/lib/dataset-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type DatasetResult = { ok: true; message: string; datasetId?: string; count?: number } | { ok: false; error: string };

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
