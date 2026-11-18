import { AgentsView, type AgentRow, type KeyOption } from "@/components/agents-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function AgentsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  const canManage = can(ctx.role, "keys.manage");
  const [agents, models, keys] = await Promise.all([
    supabase.from("model_profiles").select("id, name, description, project_id, mode, fixed_model, goal, fallbacks, locked, limits, cascade").eq("org_id", ctx.org.id).order("name"),
    supabase.from("models").select("public_name, capabilities").order("public_name"),
    // analysts cannot read api_keys (RLS): they simply see no key names
    ctx.project && canManage
      ? supabase.from("api_keys").select("id, name, prefix, profile_id").eq("project_id", ctx.project.id).is("revoked_at", null).is("system_purpose", null).order("created_at")
      : Promise.resolve({ data: [] }),
  ]);
  const chatModels = ((models.data ?? []) as { public_name: string; capabilities: { chat?: boolean } }[]).filter((m) => m.capabilities?.chat).map((m) => m.public_name);
  return (
    <AgentsView
      agents={(agents.data ?? []) as AgentRow[]}
      models={chatModels}
      keys={(keys.data ?? []) as KeyOption[]}
      projects={ctx.projects.map((p) => ({ id: p.id, name: p.name }))}
      project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null}
      canManage={canManage}
    />
  );
}
