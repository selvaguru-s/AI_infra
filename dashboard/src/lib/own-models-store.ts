import "server-only";
import { createClient } from "@/lib/supabase/server";
import type { BaseModelOption, DatasetStats, Paid, Quote, RequestStatus } from "@/lib/own-models";
import type { BuildReport } from "@/lib/training-build";

type Supa = Awaited<ReturnType<typeof createClient>>;

export type RequestRow = Quote & Paid & {
  id: string; name: string; version: number; parent_id: string | null; status: RequestStatus; dataset_id: string | null; dataset_name: string; dataset_version: number; train_examples: number; held_out_examples: number;
  base_model_label: string; base_model_repo: string; source_model: string; goal: "cheaper" | "faster" | "better"; note: string | null; quote_note: string | null;
  quoted_at: string | null; accepted_at: string | null; model_id: string | null; created_at: string; updated_at: string;
};
export type EventRow = { id: number; from_status: RequestStatus | null; to_status: RequestStatus; actor_kind: "customer" | "operator" | "system"; note: string | null; created_at: string };

export const REQUEST_COLS = "id, name, version, parent_id, status, dataset_id, dataset_name, dataset_version, train_examples, held_out_examples, base_model_label, base_model_repo, source_model, goal, note, train_price_usd, input_price_per_1m, output_price_per_1m, quote_note, quoted_at, accepted_at, model_id, charged_micro, refunded_micro, created_at, updated_at";

export async function listRequests(supabase: Supa, projectId: string): Promise<RequestRow[]> {
  const { data } = await supabase.from("own_model_requests").select(REQUEST_COLS).eq("project_id", projectId).order("created_at", { ascending: false }).limit(100);
  return (data ?? []) as unknown as RequestRow[];
}

export async function loadRequest(supabase: Supa, projectId: string, id: string): Promise<{ request: RequestRow; events: EventRow[] } | null> {
  const { data } = await supabase.from("own_model_requests").select(REQUEST_COLS).eq("id", id).eq("project_id", projectId).maybeSingle();
  if (!data) return null;
  const { data: ev } = await supabase.from("own_model_events").select("id, from_status, to_status, actor_kind, note, created_at").eq("request_id", id).order("id");
  return { request: data as unknown as RequestRow, events: (ev ?? []) as unknown as EventRow[] };
}

/** The base models the operator switched on (without the operator's notes: the database function leaves them out). */
export async function loadBaseModels(supabase: Supa): Promise<BaseModelOption[]> {
  const { data } = await supabase.rpc("tunable_base_models");
  return (data ?? []) as BaseModelOption[];
}

export type TrainingDataset = { id: string; name: string; version: number; size: number; frozen: boolean; created_at: string; stats: DatasetStats; models: Record<string, number>; warnings: string[] };

/** Training datasets of the project with the numbers the wizard needs. The training and held-out counts are counted from the items (edits change them). */
export async function loadTrainingDatasets(supabase: Supa, projectId: string): Promise<TrainingDataset[]> {
  const { data } = await supabase.from("datasets").select("id, name, version, size, frozen, created_at, report").eq("project_id", projectId).eq("purpose", "training").order("name").order("version", { ascending: false }).limit(50);
  const out: TrainingDataset[] = [];
  for (const d of data ?? []) {
    const [train, held] = await Promise.all([
      supabase.from("dataset_items").select("id", { count: "exact", head: true }).eq("dataset_id", d.id).eq("included", true).eq("held_out", false),
      supabase.from("dataset_items").select("id", { count: "exact", head: true }).eq("dataset_id", d.id).eq("included", true).eq("held_out", true),
    ]);
    const r = d.report as BuildReport | null;
    out.push({
      id: d.id, name: d.name, version: d.version, size: d.size, frozen: d.frozen, created_at: d.created_at, models: r?.models ?? {}, warnings: r?.warnings ?? [],
      stats: { trainExamples: train.count ?? 0, heldOut: held.count ?? 0, tokensP95: r?.tokens?.p95 ?? null, useCases: Object.keys(r?.use_cases ?? {}).filter((k) => k !== "not labelled") },
    });
  }
  return out;
}
