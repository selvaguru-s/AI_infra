import { PromptsView, type PromptListRow } from "@/components/prompts-view";
import { requireCap } from "@/lib/data";
import { labelMap } from "@/lib/prompts";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function PromptsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  const canManage = can(ctx.role, "keys.manage");
  let rows: PromptListRow[] = [];
  if (ctx.project) {
    const { data } = await supabase.from("prompts").select("id, slug, description, updated_at, prompt_versions(id, version), prompt_labels(label, version_id)").eq("project_id", ctx.project.id).order("slug");
    rows = ((data ?? []) as unknown as { id: string; slug: string; description: string | null; updated_at: string; prompt_versions: { id: string; version: number }[]; prompt_labels: { label: string; version_id: string }[] }[])
      .map((p) => ({ id: p.id, slug: p.slug, description: p.description, updated_at: p.updated_at, latest: Math.max(0, ...p.prompt_versions.map((v) => v.version)), labels: labelMap(p.prompt_labels, p.prompt_versions) }));
  }
  const { data: models } = await supabase.from("models").select("public_name, capabilities").order("public_name");
  const chatModels = ((models ?? []) as { public_name: string; capabilities: { chat?: boolean } }[]).filter((m) => m.capabilities?.chat).map((m) => m.public_name);
  return <PromptsView prompts={rows} models={chatModels} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} canManage={canManage} />;
}
