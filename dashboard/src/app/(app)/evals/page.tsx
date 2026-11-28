import { EvalsView, type RunRow } from "@/components/evals-view";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function EvalsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  let runs: RunRow[] = [];
  if (ctx.project) {
    const { data } = await supabase.from("eval_runs")
      .select("id, name, candidates, judge_model, rubric_kind, status, progress_done, progress_total, totals, estimate, error, created_at, datasets(name, version)")
      .eq("project_id", ctx.project.id).order("created_at", { ascending: false }).limit(100);
    runs = ((data ?? []) as unknown as (Omit<RunRow, "dataset"> & { datasets: { name: string; version: number } | null })[]).map((r) => ({ ...r, dataset: r.datasets ? `${r.datasets.name} v${r.datasets.version}` : "(deleted)" }));
  }
  const readiness = await loadReadiness(supabase, ctx.org.id, ctx.project?.id ?? null, "evals", can(ctx.role, "keys.manage"));
  return <EvalsView runs={runs} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} canManage={can(ctx.role, "keys.manage")} readiness={readiness} />;
}
