import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chQuery } from "@/lib/clickhouse";
import { PAGE_FACTS, readiness, type Facts, type PageKey, type Step } from "@/lib/readiness";

// Reads only the facts one page needs (cheap counts, in parallel). Anything that cannot be read becomes null, and a null fact never makes a step.
const none: Facts = { storeBodies: null, requests30d: null, autoRequests30d: null, keys: null, datasetsWithItems: null, runningMonitors: null, maxTenantSamples: null };

export async function loadReadiness(supabase: SupabaseClient, orgId: string, projectId: string | null, page: PageKey, canSeeKeys: boolean): Promise<Step[]> {
  const orgWide = page === "savings";                 // the Savings page reads the whole organization, so its traffic check does too
  if (!projectId && !orgWide) return [];
  const need = new Set(PAGE_FACTS[page]);
  const f: Facts = { ...none };
  const jobs: Promise<void>[] = [];
  const job = (fn: () => Promise<void>) => jobs.push(fn().catch(() => undefined));   // a failed read leaves the fact null
  if (need.has("storeBodies")) job(async () => { const { data, error } = await supabase.from("orgs").select("store_bodies").eq("id", orgId).single(); if (!error && data) f.storeBodies = !!data.store_bodies; });
  if (need.has("keys") && canSeeKeys && projectId) job(async () => {
    const { count, error } = await supabase.from("api_keys").select("id", { count: "exact", head: true }).eq("project_id", projectId).is("revoked_at", null).is("system_purpose", null);
    if (!error && count !== null) f.keys = count;
  });
  if (need.has("requests30d") || need.has("autoRequests30d")) job(async () => {
    const r = await chQuery<{ n: string | number; a: string | number }>(
      `SELECT count() AS n, countIf(selection_mode = 'auto') AS a FROM gateway.requests
       WHERE org_id = {org:UUID} ${orgWide ? "" : "AND project_id = {project:UUID}"} AND created_at >= now() - INTERVAL 30 DAY AND source IN ('', 'app') AND status < 400`,
      orgWide ? { org: orgId } : { org: orgId, project: projectId! });
    f.requests30d = Number(r[0]?.n ?? 0);
    f.autoRequests30d = Number(r[0]?.a ?? 0);
  });
  if (need.has("datasetsWithItems") && projectId) job(async () => { const { count, error } = await supabase.from("datasets").select("id", { count: "exact", head: true }).eq("project_id", projectId).gt("size", 0); if (!error && count !== null) f.datasetsWithItems = count; });
  if (need.has("runningMonitors") && projectId) job(async () => { const { count, error } = await supabase.from("quality_monitors").select("id", { count: "exact", head: true }).eq("project_id", projectId).eq("enabled", true); if (!error && count !== null) f.runningMonitors = count; });
  if (need.has("maxTenantSamples")) job(async () => {
    const { data, error } = await supabase.rpc("model_scores_for", { p_org: orgId });
    if (error) return;
    f.maxTenantSamples = ((data ?? []) as { source: string; samples: number }[]).filter((r) => r.source === "tenant").reduce((m, r) => Math.max(m, Number(r.samples) || 0), 0);
  });
  await Promise.all(jobs);
  return readiness(page, f);
}
