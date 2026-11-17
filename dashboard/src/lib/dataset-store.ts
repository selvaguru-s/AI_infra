import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chQuery } from "@/lib/clickhouse";
import { buildSampleQuery, extractItem, type DatasetFilter, type SampledItem } from "@/lib/dataset-filter";

// Module 3.8a: sampling stored request bodies into a dataset. ClickHouse has no row-level security, so the org and project
// come from the verified session in the caller and are part of every query (see buildSampleQuery).

/** Picks up to `f.size` requests (repeatable for the same seed) and turns them into items; unusable bodies are counted, not cut. */
export async function sampleFromLogs(orgId: string, projectId: string, f: DatasetFilter, feedbackIds: string[] | null): Promise<{ items: SampledItem[]; skipped: number }> {
  const { sql, params } = buildSampleQuery(orgId, projectId, f, feedbackIds);
  const rows = await chQuery<{ request_id: string; api: string; request_body: string; response_body: string }>(sql, params);
  const items: SampledItem[] = [];
  for (const r of rows) {
    const it = extractItem(r.api, r.request_id, r.request_body, r.response_body);
    if (it) items.push(it);
  }
  return { items, skipped: rows.length - items.length };
}

const CHUNK = 250;

/**
 * Creates the dataset and its items with the caller's own Supabase client, so RLS and the database guards apply to every row.
 * A failure part-way removes the half-built dataset.
 */
export async function saveDataset(
  supabase: SupabaseClient,
  p: { orgId: string; projectId: string; name: string; source: Record<string, unknown>; items: SampledItem[] },
): Promise<{ ok: true; datasetId: string; count: number } | { ok: false; error: string }> {
  const { data: d, error } = await supabase.from("datasets").insert({ org_id: p.orgId, project_id: p.projectId, name: p.name, source: p.source }).select("id").single();
  if (error || !d) {
    return { ok: false, error: error?.code === "23505" ? "A dataset with this name already exists in this project. Open it and make a new version instead." : "Could not create the dataset." };
  }
  for (let i = 0; i < p.items.length; i += CHUNK) {
    // PostgREST bulk inserts need the same keys in every object
    const rows = p.items.slice(i, i + CHUNK).map((it) => ({ org_id: p.orgId, dataset_id: d.id, input_messages: it.input_messages, original_answer: it.original_answer, expected_answer: it.expected_answer ?? null, label: it.label ?? null, source_request_id: it.source_request_id }));
    const { error: e2 } = await supabase.from("dataset_items").insert(rows);
    if (e2) {
      await supabase.from("datasets").delete().eq("id", d.id);
      return { ok: false, error: "Could not save the items. Nothing was created." };
    }
  }
  return { ok: true, datasetId: d.id, count: p.items.length };
}
