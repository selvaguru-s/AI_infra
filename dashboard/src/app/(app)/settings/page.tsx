import { SettingsView } from "@/components/settings-view";
import { requireCap } from "@/lib/data";
import { loadPickerModels } from "@/lib/catalog";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function SettingsPage() {
  const ctx = await requireCap("org.settings");
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const [{ data }, proj, trainingRow] = await Promise.all([
    supabase.from("orgs").select("store_bodies, retention_days, audit_retention_days, default_model, require_mfa").eq("id", ctx.org.id).single(),
    ctx.project ? supabase.from("projects").select("routing_settings, cache_settings").eq("id", ctx.project.id).single() : Promise.resolve({ data: null }),
    ctx.project ? supabase.from("project_training_settings").select("collect, accepted_at").eq("project_id", ctx.project.id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const training = ctx.project ? { collect: !!trainingRow.data?.collect, acceptedAt: (trainingRow.data?.accepted_at as string | null | undefined) ?? null } : null;
  const routing = ((proj.data as { routing_settings?: { default_model?: string; unknown_to_default?: boolean } } | null)?.routing_settings) ?? {};
  type CacheJSON = { exact?: { enabled?: boolean; ttl_seconds?: number; cache_nonzero_temperature?: boolean }; semantic?: { enabled?: boolean; threshold?: number; ttl_seconds?: number } };
  const cs = ((proj.data as { cache_settings?: CacheJSON } | null)?.cache_settings) ?? {};
  const cache = {
    exactEnabled: !!cs.exact?.enabled, exactTtlMinutes: Math.max(1, Math.round((cs.exact?.ttl_seconds || 3600) / 60)), nonzeroTemperature: !!cs.exact?.cache_nonzero_temperature,
    semanticEnabled: !!cs.semantic?.enabled, threshold: cs.semantic?.threshold && cs.semantic.threshold >= 0.5 ? cs.semantic.threshold : 0.95,
    semanticTtlMinutes: Math.max(1, Math.round((cs.semantic?.ttl_seconds || cs.exact?.ttl_seconds || 3600) / 60)),
  };
  const chatModels = (await loadPickerModels(ctx.org.id, { keep: [data?.default_model, routing.default_model] })).map((m) => m.id); // callable models, plus the defaults already saved
  return (
    <SettingsView
      orgId={ctx.org.id} orgName={ctx.org.name} storeBodies={!!data?.store_bodies} retentionDays={data?.retention_days ?? 30} auditRetentionDays={data?.audit_retention_days ?? 365}
      defaults={{ org: data?.default_model ?? "", project: routing.default_model ?? "", unknownToDefault: !!routing.unknown_to_default }}
      projectName={ctx.project?.name ?? null} models={chatModels}
      platformDefault={process.env.PLATFORM_DEFAULT_MODEL ?? "gpt-5-mini"}
      cache={cache} canEditProject={can(ctx.role, "projects.manage")} training={training}
      mfa={{ on: !!data?.require_mfa, isOwner: ctx.role === "owner", verified: claims?.claims?.aal === "aal2" }}
    />
  );
}
