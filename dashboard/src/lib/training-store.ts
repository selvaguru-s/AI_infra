import "server-only";
import { chQuery } from "@/lib/clickhouse";
import { buildSampleWhere, EXPORT_LIMIT, PAGE_SIZE, THUMBS_ID_LIMIT, type SampleFilters, type SampleRow } from "@/lib/training-samples";
import type { createClient } from "@/lib/supabase/server";

type Supa = Awaited<ReturnType<typeof createClient>>;

// Reads of gateway.training_samples (Phase 5, F4). ClickHouse has no row-level security: every query takes the org AND project from the
// verified session (buildSampleWhere puts both first) and passes every value as a typed parameter. The dashboard's ClickHouse user is
// read-only; deleting goes through the gateway (training-actions.ts).

// FINAL collapses duplicates the collector may have written twice; join_use_nulls makes "no judge score" a null instead of 0.
const FROM = `gateway.training_samples AS s FINAL LEFT JOIN (
  SELECT request_id, avg(score) AS score FROM gateway.quality_scores WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND score IS NOT NULL GROUP BY request_id
) AS q ON q.request_id = s.request_id`;
const SETTINGS = "SETTINGS join_use_nulls = 1";
const COLS = `s.request_id AS request_id, toString(s.created_at) AS created_at, s.api AS api, s.stream AS stream, s.model AS model, s.use_case AS use_case,
  s.prompt_tokens AS prompt_tokens, s.completion_tokens AS completion_tokens, s.messages AS messages, s.answer AS answer, q.score AS score`;

/** Request ids the user gave a thumb in this project (from Postgres, RLS applies). null when the thumbs filter is off. */
export async function thumbIds(supabase: Supa, projectId: string, thumbs: SampleFilters["thumbs"]): Promise<string[] | null> {
  if (thumbs !== "up" && thumbs !== "down") return null;
  const { data } = await supabase.from("feedback").select("request_id").eq("project_id", projectId).eq("rating", thumbs === "up" ? 1 : -1).order("updated_at", { ascending: false }).limit(THUMBS_ID_LIMIT);
  return (data ?? []).map((r) => r.request_id as string);
}

/** The thumb of each listed request (one person's up beats nothing; a down wins if both exist). */
export async function ratingsFor(supabase: Supa, projectId: string, ids: string[]): Promise<Map<string, "up" | "down">> {
  const out = new Map<string, "up" | "down">();
  if (ids.length === 0) return out;
  const { data } = await supabase.from("feedback").select("request_id, rating").eq("project_id", projectId).in("request_id", ids).not("rating", "is", null);
  for (const r of data ?? []) {
    const v = r.rating === -1 ? "down" : "up";
    if (v === "down" || !out.has(r.request_id as string)) out.set(r.request_id as string, v);
  }
  return out;
}

export type Summary = { total: number; byDay: { day: string; n: number }[]; byModel: { k: string; n: number }[]; byUseCase: { k: string; n: number }[]; masked: Record<string, number> };

export async function loadSummary(orgId: string, projectId: string, f: SampleFilters, ids: string[] | null): Promise<Summary> {
  const { where, params } = buildSampleWhere(orgId, projectId, f, new Date(), ids);
  const [days, models, cases, mask] = await Promise.all([
    chQuery<{ day: string; n: number }>(`SELECT toString(toDate(s.created_at)) AS day, count() AS n FROM ${FROM} WHERE ${where} GROUP BY day ORDER BY day ${SETTINGS}`, params),
    chQuery<{ k: string; n: number }>(`SELECT s.model AS k, count() AS n FROM ${FROM} WHERE ${where} GROUP BY k ORDER BY n DESC, k LIMIT 8 ${SETTINGS}`, params),
    chQuery<{ k: string; n: number }>(`SELECT if(s.use_case = '', 'not labelled', s.use_case) AS k, count() AS n FROM ${FROM} WHERE ${where} GROUP BY k ORDER BY n DESC, k LIMIT 8 ${SETTINGS}`, params),
    chQuery<{ m: Record<string, number | string> }>(`SELECT sumMap(s.mask_counts) AS m FROM ${FROM} WHERE ${where} ${SETTINGS}`, params),
  ]);
  const masked: Record<string, number> = {};
  for (const [k, v] of Object.entries(mask[0]?.m ?? {})) masked[k] = Number(v); // a Map column comes back as a JSON object (UInt64 may be a string)
  return { total: days.reduce((a, d) => a + Number(d.n), 0), byDay: days.map((d) => ({ day: d.day, n: Number(d.n) })), byModel: models.map((x) => ({ k: x.k, n: Number(x.n) })), byUseCase: cases.map((x) => ({ k: x.k, n: Number(x.n) })), masked };
}

/** One page, newest first. `before` is the keyset cursor "created_at|request_id" of the last row of the previous page. */
export async function listSamples(orgId: string, projectId: string, f: SampleFilters, before: string | null, ids: string[] | null, limit = PAGE_SIZE): Promise<{ rows: SampleRow[]; next: string | null }> {
  const { where, params } = buildSampleWhere(orgId, projectId, f, new Date(), ids);
  let cursor = "";
  if (before && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\|req_[0-9a-f]{24}$/.test(before)) {
    const [ts, id] = before.split("|");
    cursor = " AND (s.created_at, s.request_id) < (parseDateTime64BestEffort({cts:String}, 3, 'UTC'), {cid:String})";
    params.cts = ts;
    params.cid = id;
  }
  const rows = await chQuery<SampleRow>(`SELECT ${COLS} FROM ${FROM} WHERE ${where}${cursor} ORDER BY s.created_at DESC, s.request_id DESC LIMIT ${limit + 1} ${SETTINGS}`, params);
  const page = rows.slice(0, limit).map((r) => ({ ...r, score: r.score === null || r.score === undefined ? null : Number(r.score) }));
  const last = page[page.length - 1];
  return { rows: page, next: rows.length > limit && last ? `${last.created_at}|${last.request_id}` : null };
}

/** Values for the model and use-case drop-downs (all time, this project). */
export async function sampleOptions(orgId: string, projectId: string): Promise<{ models: string[]; useCases: string[] }> {
  const params = { org: orgId, project: projectId };
  const [m, u] = await Promise.all([
    chQuery<{ v: string }>(`SELECT model AS v FROM gateway.training_samples WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND model != '' GROUP BY v ORDER BY v LIMIT 200`, params),
    chQuery<{ v: string }>(`SELECT use_case AS v FROM gateway.training_samples WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND use_case != '' GROUP BY v ORDER BY v LIMIT 200`, params),
  ]);
  return { models: m.map((x) => x.v), useCases: u.map((x) => x.v) };
}

/** Every sample of the project, no filters (for the "delete all" confirmation). */
export async function projectSampleCount(orgId: string, projectId: string): Promise<number> {
  const r = await chQuery<{ n: number }>(`SELECT uniqExact(request_id) AS n FROM gateway.training_samples WHERE org_id = {org:UUID} AND project_id = {project:UUID}`, { org: orgId, project: projectId });
  return Number(r[0]?.n ?? 0);
}

/** Rows for the JSONL download: the current filters, newest first, at most EXPORT_LIMIT. */
export async function exportRows(orgId: string, projectId: string, f: SampleFilters, ids: string[] | null): Promise<SampleRow[]> {
  const { where, params } = buildSampleWhere(orgId, projectId, f, new Date(), ids);
  return chQuery<SampleRow>(`SELECT ${COLS} FROM ${FROM} WHERE ${where} ORDER BY s.created_at DESC, s.request_id DESC LIMIT ${EXPORT_LIMIT} ${SETTINGS}`, params);
}
