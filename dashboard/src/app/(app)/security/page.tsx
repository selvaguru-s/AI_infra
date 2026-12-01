import { SecurityView } from "@/components/security-view";
import { loadCatalog } from "@/lib/catalog";
import { parseJudge } from "@/lib/security-judge";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { parsePolicy, type CatalogItem } from "@/lib/security-policy";
import { parseSchemaRow, type RuleRow } from "@/lib/security-rules";
import { createClient } from "@/lib/supabase/server";

// Phase 4 G3: the organization's security baseline and the current project's own settings. Everything is read as the signed-in user
// (RLS lets owners, admins, developers and analysts read policies; only owners and admins can write them, through database functions).
// The page cap "org.settings" is the same two roles that can write, and only hides the link.
export default async function SecurityPage() {
  const ctx = await requireCap("org.settings");
  const supabase = await createClient();
  const [catalog, org, project, effective, models, rules, judgeRow] = await Promise.all([
    supabase.rpc("security_guardrail_catalog"),
    supabase.from("org_security_policies").select("policy").eq("org_id", ctx.org.id).maybeSingle(),
    ctx.project ? supabase.from("project_security_policies").select("policy").eq("project_id", ctx.project.id).maybeSingle() : Promise.resolve({ data: null }),
    ctx.project ? supabase.from("projects").select("effective_security_policy").eq("id", ctx.project.id).maybeSingle() : Promise.resolve({ data: null }),
    loadCatalog({ orgId: ctx.org.id }).then((c) => c.models, () => []), // the regions the catalog knows (for the routing settings); the page works without them
    supabase.from("security_rules").select("id, project_id, name, enabled, config, kind").eq("org_id", ctx.org.id).order("created_at"),
    supabase.from("security_judge_settings").select("enabled, daily_budget_usd, model").eq("org_id", ctx.org.id).maybeSingle(),
  ]);
  const knownRegions = [...new Set(models.flatMap((m) => m.routes.filter((r) => r.callable).map((r) => r.region)))];
  const allRules = (rules.data ?? []) as RuleRow[];
  const items = ((catalog.data ?? []) as CatalogItem[]);
  return (
    <SecurityView
      judge={parseJudge(judgeRow.data as { enabled?: unknown; daily_budget_usd?: unknown; model?: unknown } | null)}
      knownRegions={knownRegions}
      catalog={items}
      orgName={ctx.org.name}
      project={ctx.project ? { name: ctx.project.name } : null}
      orgPolicy={parsePolicy((org.data as { policy?: unknown } | null)?.policy)}
      projectPolicy={parsePolicy((project.data as { policy?: unknown } | null)?.policy)}
      effective={parsePolicy((effective.data as { effective_security_policy?: unknown } | null)?.effective_security_policy)}
      orgRules={allRules.filter((r) => r.project_id === null && r.kind !== "schema")}
      projectRules={ctx.project ? allRules.filter((r) => r.project_id === ctx.project!.id && r.kind !== "schema") : []}
      schema={ctx.project ? parseSchemaRow(allRules.find((r) => r.project_id === ctx.project!.id && r.kind === "schema")) : null}
      canEditOrg={can(ctx.role, "org.settings")}
      canEditProject={can(ctx.role, "projects.manage")}
      error={catalog.error ? "The list of guardrails could not be loaded right now. Reload the page in a moment." : null}
    />
  );
}
