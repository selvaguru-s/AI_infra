import { notFound } from "next/navigation";
import { PromptDetailView, type LabelRow, type VersionRow } from "@/components/prompt-detail-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function PromptPage({ params }: { params: Promise<{ slug: string }> }) {
  const ctx = await requireCap("logs.view");
  const { slug } = await params;
  if (!ctx.project || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(slug)) notFound();
  const supabase = await createClient();
  const { data: prompt } = await supabase.from("prompts").select("id, slug, description").eq("project_id", ctx.project.id).eq("slug", slug).maybeSingle();
  if (!prompt) notFound();
  const [versions, labels, models] = await Promise.all([
    supabase.from("prompt_versions").select("id, version, messages, default_model, params, note, created_at").eq("prompt_id", prompt.id).order("version", { ascending: false }),
    supabase.from("prompt_labels").select("id, label, version_id").eq("prompt_id", prompt.id).order("label"),
    supabase.from("models").select("public_name, capabilities").order("public_name"),
  ]);
  const chatModels = ((models.data ?? []) as { public_name: string; capabilities: { chat?: boolean } }[]).filter((m) => m.capabilities?.chat).map((m) => m.public_name);
  return <PromptDetailView prompt={prompt} versions={(versions.data ?? []) as VersionRow[]} labels={(labels.data ?? []) as LabelRow[]} models={chatModels} canManage={can(ctx.role, "keys.manage")} />;
}
