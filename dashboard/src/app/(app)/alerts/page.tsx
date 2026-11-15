import { AlertsView, type AlertRow, type ChannelRow, type RuleRow } from "@/components/alerts-view";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function AlertsPage() {
  const ctx = await requireCap("logs.view");
  const supabase = await createClient();
  const canManage = can(ctx.role, "projects.manage");
  const [alerts, rules, channels] = await Promise.all([
    supabase.from("alerts").select("id, rule_id, type, severity, title, details, fired_at, resolved_at").eq("org_id", ctx.org.id).order("fired_at", { ascending: false }).limit(100),
    supabase.from("alert_rules").select("id, name, type, params, channel_ids, enabled, project_id").eq("org_id", ctx.org.id).order("created_at"),
    // channels hold webhook URLs and signing secrets: RLS lets only owners and admins read them
    canManage ? supabase.from("alert_channels").select("id, type, name, target, secret, enabled").eq("org_id", ctx.org.id).order("created_at") : Promise.resolve({ data: [] }),
  ]);
  return (
    <AlertsView
      orgId={ctx.org.id}
      alerts={(alerts.data ?? []) as AlertRow[]}
      rules={(rules.data ?? []) as RuleRow[]}
      channels={(channels.data ?? []) as ChannelRow[]}
      projects={ctx.projects.map((p) => ({ id: p.id, name: p.name }))}
      canManage={canManage}
    />
  );
}
