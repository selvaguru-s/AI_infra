import { TrainingView } from "@/components/training-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import { parseSampleFilters, THUMBS_ID_LIMIT } from "@/lib/training-samples";
import type { BuildRow } from "@/components/training-view";
import { loadTeachers } from "@/lib/relabel-store";
import { listSamples, loadSummary, projectSampleCount, ratingsFor, sampleOptions, thumbIds, type Summary } from "@/lib/training-store";
import { EmptyState } from "@/components/empty-state";
import { Database } from "lucide-react";

export default async function TrainingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireCap("logs.view");
  if (!ctx.project) {
    return <div className="mx-auto max-w-[1400px]"><EmptyState icon={Database} title="Select a project first." hint="Training data is collected per project. Pick a project in the top bar." /></div>;
  }
  const sp = await searchParams;
  const filters = parseSampleFilters(sp);
  const before = typeof sp.before === "string" ? sp.before : null;
  const supabase = await createClient();
  const [ids, settings, builds, teachers] = await Promise.all([
    thumbIds(supabase, ctx.project.id, filters.thumbs),
    supabase.from("project_training_settings").select("collect").eq("project_id", ctx.project.id).maybeSingle(),
    supabase.from("dataset_builds").select("id, name, status, dataset_id, report, error, created_at, finished_at").eq("project_id", ctx.project.id).order("created_at", { ascending: false }).limit(8),
    can(ctx.role, "keys.manage") ? loadTeachers(supabase, ctx.org.id) : Promise.resolve([]),
  ]);
  let data: Awaited<ReturnType<typeof listSamples>> | null = null;
  let summary: Summary | null = null;
  let options = { models: [] as string[], useCases: [] as string[] };
  let totalAll = 0;
  let error: string | null = null;
  try {
    [data, summary, options, totalAll] = await Promise.all([
      listSamples(ctx.org.id, ctx.project.id, filters, before, ids),
      loadSummary(ctx.org.id, ctx.project.id, filters, ids),
      sampleOptions(ctx.org.id, ctx.project.id),
      projectSampleCount(ctx.org.id, ctx.project.id),
    ]);
  } catch {
    error = "The training data store is not reachable right now. Try again in a moment.";
  }
  const ratings = await ratingsFor(supabase, ctx.project.id, (data?.rows ?? []).map((r) => r.request_id));
  const { before: _b, ...rest } = sp; // eslint-disable-line @typescript-eslint/no-unused-vars
  return (
    <TrainingView
      rows={(data?.rows ?? []).map((r) => ({ ...r, rating: ratings.get(r.request_id) ?? null }))}
      next={data?.next ?? null}
      filters={filters}
      options={options}
      summary={summary}
      totalAll={totalAll}
      collecting={!!settings.data?.collect}
      projectName={ctx.project.name}
      canDelete={can(ctx.role, "projects.manage")}
      canBuild={can(ctx.role, "keys.manage")}
      builds={(builds.data ?? []) as BuildRow[]}
      teachers={teachers}
      error={error}
      baseQuery={new URLSearchParams(Object.entries(rest).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : []))).toString()}
      isFirstPage={!before}
      thumbsCapped={!!ids && ids.length >= THUMBS_ID_LIMIT}
    />
  );
}
