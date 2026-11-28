import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { chQuery } from "@/lib/clickhouse";
import { PAGE_FACTS, readiness, type Facts, type PageKey, type Step } from "@/lib/readiness";

// Reads only the facts one page needs (cheap counts, in parallel). Anything that cannot be read becomes null, and a null fact never makes a step.
const none: Facts = { storeBodies: null, requests30d: null, autoRequests30d: null, keys: null, datasetsWithItems: null, runningMonitors: null, maxTenantSamples: null, feedbackCount: null, evalRunsDone: null, trialsStarted: null, promptsCount: null, promptRequests30d: null };

export async function loadReadiness(supabase: SupabaseClient, orgId: string, projectId: string | null, page: PageKey, canSeeKeys: boolean): Promise<Step[]> {
  const orgWide = page === "savings";                 // the Savings page reads the whole organization, so its traffic check does too
  if (!projectId && !orgWide) return [];
  return readiness(page, await readFacts(supabase, orgId, projectId, new Set(PAGE_FACTS[page]), canSeeKeys, orgWide));
}

/** Reads the named facts (cheap counts, in parallel). Facts nobody asked for stay null. */
export async function readFacts(supabase: SupabaseClient, orgId: string, projectId: string | null, need: Set<keyof Facts>, canSeeKeys: boolean, orgWide = false): Promise<Facts> {
  const f: Facts = { ...none };
  const jobs: Promise<void>[] = [];
  const job = (fn: () => Promise<void>) => jobs.push(fn().catch(() => undefined));   // a failed read leaves the fact null
  if (need.has("storeBodies")) job(async () => { const { data, error } = await supabase.from("orgs").select("store_bodies").eq("id", orgId).single(); if (!error && data) f.storeBodies = !!data.store_bodies; });
  if (need.has("keys") && canSeeKeys && projectId) job(async () => {
    const { count, error } = await supabase.from("api_keys").select("id", { count: "exact", head: true }).eq("project_id", projectId).is("revoked_at", null).is("system_purpose", null);
    if (!error && count !== null) f.keys = count;
  });
  if (need.has("requests30d") || need.has("autoRequests30d") || need.has("promptRequests30d")) job(async () => {
    const r = await chQuery<{ n: string | number; a: string | number; p: string | number }>(
      `SELECT count() AS n, countIf(selection_mode = 'auto') AS a, countIf(prompt_id != '') AS p FROM gateway.requests
       WHERE org_id = {org:UUID} ${orgWide ? "" : "AND project_id = {project:UUID}"} AND created_at >= now() - INTERVAL 30 DAY AND source IN ('', 'app') AND status < 400`,
      orgWide ? { org: orgId } : { org: orgId, project: projectId! });
    f.requests30d = Number(r[0]?.n ?? 0);
    f.autoRequests30d = Number(r[0]?.a ?? 0);
    f.promptRequests30d = Number(r[0]?.p ?? 0);
  });
  if (need.has("datasetsWithItems") && projectId) job(async () => { const { count, error } = await supabase.from("datasets").select("id", { count: "exact", head: true }).eq("project_id", projectId).gt("size", 0); if (!error && count !== null) f.datasetsWithItems = count; });
  if (need.has("runningMonitors") && projectId) job(async () => { const { count, error } = await supabase.from("quality_monitors").select("id", { count: "exact", head: true }).eq("project_id", projectId).eq("enabled", true); if (!error && count !== null) f.runningMonitors = count; });
  if (need.has("maxTenantSamples")) job(async () => {
    const { data, error } = await supabase.rpc("model_scores_for", { p_org: orgId });
    if (error) return;
    f.maxTenantSamples = ((data ?? []) as { source: string; samples: number }[]).filter((r) => r.source === "tenant").reduce((m, r) => Math.max(m, Number(r.samples) || 0), 0);
  });
  const count = (table: string, filter: (q: ReturnType<ReturnType<SupabaseClient["from"]>["select"]>) => unknown, set: (n: number) => void) => job(async () => {
    const { count: c, error } = await (filter(supabase.from(table).select("id", { count: "exact", head: true })) as PromiseLike<{ count: number | null; error: unknown }>);
    if (!error && c !== null) set(c);
  });
  if (projectId) {
    if (need.has("feedbackCount")) count("feedback", (q) => q.eq("project_id", projectId), (c) => { f.feedbackCount = c; });
    if (need.has("evalRunsDone")) count("eval_runs", (q) => q.eq("project_id", projectId).eq("status", "done"), (c) => { f.evalRunsDone = c; });
    if (need.has("trialsStarted")) count("canary_trials", (q) => q.eq("project_id", projectId), (c) => { f.trialsStarted = c; });
    if (need.has("promptsCount")) count("prompts", (q) => q.eq("project_id", projectId), (c) => { f.promptsCount = c; });
  }
  await Promise.all(jobs);
  return f;
}
