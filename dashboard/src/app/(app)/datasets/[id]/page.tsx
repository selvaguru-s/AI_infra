import { notFound } from "next/navigation";
import { DatasetDetailView, type ItemRow, type VersionLink } from "@/components/dataset-detail-view";
import { requireCap } from "@/lib/data";
import type { BuildReport } from "@/lib/training-build";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const PAGE = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default async function DatasetPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string }> }) {
  const ctx = await requireCap("logs.view");
  const { id } = await params;
  if (!ctx.project || !UUID.test(id)) notFound();
  const supabase = await createClient();
  const { data: d } = await supabase.from("datasets").select("id, name, version, size, frozen, source, created_at, project_id, purpose, report").eq("id", id).eq("project_id", ctx.project.id).maybeSingle();
  if (!d) notFound();
  const pages = Math.max(1, Math.ceil(d.size / PAGE));
  const page = Math.min(Math.max(1, Number((await searchParams).page) || 1), pages);
  const [items, versions] = await Promise.all([
    supabase.from("dataset_items").select("id, input_messages, original_answer, expected_answer, label, included, held_out, relabelled_by", { count: "exact" }).eq("dataset_id", id).order("created_at").order("id").range((page - 1) * PAGE, page * PAGE - 1),
    supabase.from("datasets").select("id, version, frozen").eq("project_id", ctx.project.id).eq("name", d.name).order("version"),
  ]);
  return <DatasetDetailView dataset={d} report={(d.report as BuildReport | null) ?? null} items={(items.data ?? []) as ItemRow[]} versions={(versions.data ?? []) as VersionLink[]} page={page} pages={pages} total={items.count ?? d.size} canManage={can(ctx.role, "keys.manage")} />;
}
