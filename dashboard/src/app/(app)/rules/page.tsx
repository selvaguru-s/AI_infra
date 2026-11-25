import { RulesView, type ModelRuleRow } from "@/components/rules-view";
import type { AgentRow, KeyOption } from "@/components/agents-view";
import { requireCap } from "@/lib/data";
import { loadPickerModels } from "@/lib/catalog";
import { savedAgentModels } from "@/lib/models-list";
import { can } from "@/lib/roles";
import { chQuery } from "@/lib/clickhouse";
import { createClient } from "@/lib/supabase/server";

export default async function RulesPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  const canManage = can(ctx.role, "keys.manage");
  const [rules, agents, keys] = await Promise.all([
    supabase.from("model_rules").select("id, scope, scope_id, pattern, action, target, goal, priority, enabled, note, split_pct").eq("org_id", ctx.org.id).order("priority").order("created_at"),
    supabase.from("model_profiles").select("id, name, description, project_id, mode, fixed_model, goal, fallbacks, locked").eq("org_id", ctx.org.id).order("name"),
    ctx.project && canManage
      ? supabase.from("api_keys").select("id, name, prefix, profile_id").eq("project_id", ctx.project.id).is("revoked_at", null).is("system_purpose", null).order("created_at")
      : Promise.resolve({ data: [] }),
  ]);
  // how often each rule changed a request in the last 30 days (request log); the page still works without it
  let hits: Record<string, number> = {};
  try {
    const rows = await chQuery<{ rule_id: string; n: string }>(
      "SELECT rule_id, count() AS n FROM gateway.requests WHERE org_id = {org:UUID} AND rule_id != '' AND created_at >= now() - INTERVAL 30 DAY GROUP BY rule_id",
      { org: ctx.org.id },
    );
    hits = Object.fromEntries(rows.map((r) => [r.rule_id, Number(r.n)]));
  } catch {
    hits = {};
  }
  const ruleTargets = ((rules.data ?? []) as ModelRuleRow[]).filter((r) => r.action === "model").map((r) => r.target);
  const chatModels = (await loadPickerModels(ctx.org.id, { keep: [...savedAgentModels((agents.data ?? []) as AgentRow[]), ...ruleTargets] })).map((m) => m.id); // callable models, plus what saved agents and rules already use
  return (
    <RulesView
      rules={(rules.data ?? []) as ModelRuleRow[]}
      agents={(agents.data ?? []) as AgentRow[]}
      keys={(keys.data ?? []) as KeyOption[]}
      models={chatModels}
      projects={ctx.projects.map((p) => ({ id: p.id, name: p.name }))}
      project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null}
      hits={hits}
      canManage={canManage}
    />
  );
}
