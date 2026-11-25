import { PlaygroundView, type ModelOption } from "@/components/playground-view";
import { loadCatalog } from "@/lib/catalog";
import { requireCap } from "@/lib/data";
import { callableChatModels } from "@/lib/models-list";
import { variablesOf, type PromptMessage } from "@/lib/prompts";
import { createClient } from "@/lib/supabase/server";

export default async function PlaygroundPage({ searchParams }: { searchParams: Promise<{ model?: string; prompt?: string; label?: string; version?: string }> }) {
  const ctx = await requireCap("keys.manage");
  const supabase = await createClient();
  // only models that can be called today (deployed and switched on), not every model in the catalog: a request for an undeployed one fails
  const catalog = await loadCatalog({ orgId: ctx.org.id });
  const data = callableChatModels(catalog.models).map((m) => ({ public_name: m.id, display_name: m.name, family: m.family ?? "" }));
  const sp = await searchParams;
  const wanted = sp.model; // e.g. from a model page: "Try in Playground"
  // module 3.7c: "Test in Playground" from a stored prompt (?prompt=slug&label=production or &version=2)
  let stored: { slug: string; label?: string; version?: number; variables: string[] } | null = null;
  if (ctx.project && typeof sp.prompt === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(sp.prompt)) {
    const ref = sp.version && /^\d+$/.test(sp.version) ? { version: Number(sp.version) } : { label: /^[a-z0-9][a-z0-9_-]{0,30}$/.test(sp.label ?? "") ? sp.label! : "production" };
    const { data: p } = await supabase.from("prompts").select("id").eq("project_id", ctx.project.id).eq("slug", sp.prompt).maybeSingle();
    if (p) {
      let msgs: PromptMessage[] | null = null;
      if ("version" in ref) {
        const { data: v } = await supabase.from("prompt_versions").select("messages").eq("prompt_id", p.id).eq("version", ref.version).maybeSingle();
        msgs = (v?.messages as PromptMessage[] | undefined) ?? null;
      } else {
        const { data: l } = await supabase.from("prompt_labels").select("prompt_versions(messages)").eq("prompt_id", p.id).eq("label", ref.label).maybeSingle();
        msgs = ((l?.prompt_versions as unknown as { messages: PromptMessage[] } | null)?.messages) ?? null;
      }
      if (msgs) stored = { slug: sp.prompt, ...ref, variables: variablesOf(msgs) };
    }
  }
  // editable datasets of this project, for "Save as dataset item" in Compare (module 3.8b)
  const datasets = ctx.project ? ((await supabase.from("datasets").select("id, name, version").eq("project_id", ctx.project.id).eq("frozen", false).order("name").order("version", { ascending: false })).data ?? []) : [];
  return <PlaygroundView initialModel={typeof wanted === "string" ? wanted : undefined} orgId={ctx.org.id} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} models={(data ?? []) as ModelOption[]} storedPrompt={stored} datasets={datasets as { id: string; name: string; version: number }[]} />;
}
