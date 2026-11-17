import { notFound } from "next/navigation";
import { EvalRunView, type RunDetail, type WorstItem } from "@/components/eval-run-view";
import { requireCap } from "@/lib/data";
import { shapeReport, type ReportRaw } from "@/lib/eval-report";
import type { ItemMessage } from "@/lib/dataset-filter";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORST = 20;

export default async function EvalRunPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCap("logs.view");
  const { id } = await params;
  if (!ctx.project || !UUID.test(id)) notFound();
  const supabase = await createClient();
  const { data: run } = await supabase.from("eval_runs")
    .select("id, name, candidates, judge_model, rubric_kind, rubric_text, compare_original, max_cost_usd, estimate, status, progress_done, progress_total, totals, error, created_at, started_at, finished_at, dataset_id, datasets(name, version)")
    .eq("id", id).eq("project_id", ctx.project.id).maybeSingle();
  if (!run) notFound();
  const ds = (run as unknown as { datasets: { name: string; version: number } | null }).datasets;

  const [report, worst] = await Promise.all([
    supabase.rpc("eval_report", { p_run: id }),
    supabase.rpc("eval_worst_items", { p_run: id, p_limit: WORST }),
  ]);
  const rows = shapeReport((report.data ?? []) as ReportRaw[], run.candidates as string[]);
  const worstRows = (worst.data ?? []) as { item_id: string; worst_score: number | string; avg_score: number | string; scored: number | string }[];
  const ids = worstRows.map((w) => w.item_id);
  let items: WorstItem[] = [];
  if (ids.length > 0) {
    const [it, rs] = await Promise.all([
      supabase.from("dataset_items").select("id, input_messages, original_answer, expected_answer").in("id", ids),
      supabase.from("eval_results").select("item_id, model, answer, score, reason, verdict, error, judge_error, cost_usd, latency_ms").eq("run_id", id).in("item_id", ids),
    ]);
    const byItem = new Map(((it.data ?? []) as { id: string; input_messages: ItemMessage[]; original_answer: string | null; expected_answer: string | null }[]).map((i) => [i.id, i]));
    const resByItem = new Map<string, WorstItem["answers"]>();
    for (const r of (rs.data ?? []) as (WorstItem["answers"][number] & { item_id: string })[]) resByItem.set(r.item_id, [...(resByItem.get(r.item_id) ?? []), r]);
    items = worstRows.flatMap((w) => {
      const i = byItem.get(w.item_id);
      if (!i) return [];
      const answers = (resByItem.get(w.item_id) ?? []).sort((a, b) => (run.candidates as string[]).indexOf(a.model) - (run.candidates as string[]).indexOf(b.model));
      return [{ id: w.item_id, worst: Number(w.worst_score), avg: Number(w.avg_score), messages: i.input_messages, original: i.original_answer, expected: i.expected_answer, answers }];
    });
  }
  const detail: RunDetail = {
    id: run.id, name: run.name, dataset: ds ? `${ds.name} v${ds.version}` : "(deleted dataset)", datasetId: run.dataset_id as string, candidates: run.candidates as string[], judge: run.judge_model,
    rubricKind: run.rubric_kind, rubricText: run.rubric_text, compare: run.compare_original, maxCostUsd: run.max_cost_usd === null ? null : Number(run.max_cost_usd),
    estimate: (run.estimate ?? {}) as RunDetail["estimate"], status: run.status, done: run.progress_done, total: run.progress_total,
    totals: (run.totals ?? {}) as RunDetail["totals"], error: run.error, createdAt: run.created_at, finishedAt: run.finished_at,
  };
  return <EvalRunView run={detail} report={rows} worst={items} canManage={can(ctx.role, "keys.manage")} />;
}
