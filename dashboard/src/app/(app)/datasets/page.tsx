import { DatasetsView, type DatasetRow } from "@/components/datasets-view";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { loadPickerModels } from "@/lib/catalog";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function DatasetsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  let rows: DatasetRow[] = [];
  if (ctx.project) {
    const { data } = await supabase.from("datasets").select("id, name, version, size, frozen, source, created_at").eq("project_id", ctx.project.id).order("name").order("version", { ascending: false });
    rows = (data ?? []) as DatasetRow[];
  }
  const readiness = await loadReadiness(supabase, ctx.org.id, ctx.project?.id ?? null, "datasets", can(ctx.role, "keys.manage"));
  const chatModels = (await loadPickerModels(ctx.org.id)).map((m) => m.id);
  return <DatasetsView datasets={rows} models={chatModels} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} canManage={can(ctx.role, "keys.manage")} readiness={readiness} />;
}
