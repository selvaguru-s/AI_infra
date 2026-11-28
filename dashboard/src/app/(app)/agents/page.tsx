import { AgentsView, type AgentRow, type KeyOption } from "@/components/agents-view";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { loadPickerModels } from "@/lib/catalog";
import { savedAgentModels } from "@/lib/models-list";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function AgentsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  const canManage = can(ctx.role, "keys.manage");
  const [agents, keys] = await Promise.all([
    supabase.from("model_profiles").select("id, name, description, project_id, mode, fixed_model, goal, fallbacks, locked, limits, cascade").eq("org_id", ctx.org.id).order("name"),
    // analysts cannot read api_keys (RLS): they simply see no key names
    ctx.project && canManage
      ? supabase.from("api_keys").select("id, name, prefix, profile_id").eq("project_id", ctx.project.id).is("revoked_at", null).is("system_purpose", null).order("created_at")
      : Promise.resolve({ data: [] }),
  ]);
  const readiness = await loadReadiness(supabase, ctx.org.id, ctx.project?.id ?? null, "agents", canManage);
  const chatModels = (await loadPickerModels(ctx.org.id, { keep: savedAgentModels((agents.data ?? []) as AgentRow[]) })).map((m) => m.id); // callable models, plus what saved agents already use
  return (
    <AgentsView
      agents={(agents.data ?? []) as AgentRow[]}
      models={chatModels}
      keys={(keys.data ?? []) as KeyOption[]}
      projects={ctx.projects.map((p) => ({ id: p.id, name: p.name }))}
      project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null}
      canManage={canManage}
      readiness={readiness}
    />
  );
}
