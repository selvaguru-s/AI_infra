import { DatasetsView, type DatasetRow } from "@/components/datasets-view";
import { requireCap } from "@/lib/data";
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
  const { data: models } = await supabase.from("models").select("public_name, capabilities").order("public_name");
  const chatModels = ((models ?? []) as { public_name: string; capabilities: { chat?: boolean } }[]).filter((m) => m.capabilities?.chat).map((m) => m.public_name);
  return <DatasetsView datasets={rows} models={chatModels} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} canManage={can(ctx.role, "keys.manage")} />;
}
