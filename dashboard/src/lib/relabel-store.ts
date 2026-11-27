import "server-only";
import { chQuery } from "@/lib/clickhouse";
import { loadPickerModels } from "@/lib/catalog";
import { RELABEL_MAX_TOKENS, estimateUsd, type Prices, type Teacher, type WeakStats } from "@/lib/relabel";
import type { BuildForm } from "@/lib/training-build";
import { buildSampleWhere, REQUEST_ID, THUMBS_ID_LIMIT, type SampleFilters } from "@/lib/training-samples";
import type { createClient } from "@/lib/supabase/server";

type Supa = Awaited<ReturnType<typeof createClient>>;

/**
 * The teacher models this organization may pick: the ones the platform operator switched on (after checking the provider's terms) that the org can also call,
 * with the price the org pays (its markup included). The database function lists names only.
 */
export async function loadTeachers(supabase: Supa, orgId: string): Promise<Teacher[]> {
  const { data } = await supabase.rpc("teacher_models");
  const allowed = new Set(((data ?? []) as { model: string }[]).map((r) => r.model));
  if (allowed.size === 0) return [];
  const callable = await loadPickerModels(orgId, { chatOnly: true });
  return callable.filter((m) => allowed.has(m.id)).map((m) => ({ id: m.id, inputPer1m: m.fromInput, outputPer1m: m.fromOutput }));
}

const FROM = `gateway.training_samples AS s FINAL LEFT JOIN (
  SELECT request_id, avg(score) AS score FROM gateway.quality_scores WHERE org_id = {org:UUID} AND project_id = {project:UUID} AND score IS NOT NULL GROUP BY request_id
) AS q ON q.request_id = s.request_id`;

/**
 * How much the weak answers add up to, for the cost estimate. "Weak" is what the builder would otherwise drop: a thumbs-down (when thumbs-down are left out) or a
 * score below the minimum. Like the builder it looks at the window, model, use case and format of the page, not at the page's score or thumbs filters. It counts
 * BEFORE duplicates are removed, so it is an upper bound; with more weak answers than the example limit it counts the share that fits.
 * Org and project come from the session; every value is a typed query parameter.
 */
export async function loadWeakStats(supabase: Supa, orgId: string, projectId: string, form: BuildForm, filters: SampleFilters): Promise<{ stats: WeakStats; capped: boolean }> {
  const base: SampleFilters = { ...filters, minScore: undefined, thumbs: "" };
  const { where, params } = buildSampleWhere(orgId, projectId, base, new Date(), null);
  const min = form.minScore.trim() !== "" ? Number(form.minScore) : filters.minScore;
  const weak: string[] = [];
  if (min !== undefined && Number.isFinite(min)) { weak.push("q.score < {weakmin:Float64}"); params.weakmin = min; }
  if (form.dropThumbsDown && filters.thumbs !== "up") {
    const { data } = await supabase.from("feedback").select("request_id").eq("project_id", projectId).eq("rating", -1).limit(THUMBS_ID_LIMIT);
    const ids = (data ?? []).map((r) => r.request_id as string).filter((id) => REQUEST_ID.test(id));
    if (ids.length) { weak.push("s.request_id IN {downids:Array(String)}"); params.downids = `[${ids.map((id) => `'${id}'`).join(",")}]`; }
  }
  if (weak.length === 0) return { stats: { weak: 0, promptTokens: 0, answerTokens: 0 }, capped: false };
  const [row] = await chQuery<{ n: number | string; p: number | string; a: number | string }>(
    `SELECT count() AS n, sum(s.prompt_tokens) AS p, sum(least(s.completion_tokens, ${RELABEL_MAX_TOKENS})) AS a FROM ${FROM} WHERE ${where} AND (${weak.join(" OR ")}) SETTINGS join_use_nulls = 1`, params);
  const n = Number(row?.n ?? 0), p = Number(row?.p ?? 0), a = Number(row?.a ?? 0);
  const max = Number(form.maxItems);
  if (Number.isFinite(max) && max > 0 && n > max) {
    const share = max / n;
    return { stats: { weak: max, promptTokens: Math.round(p * share), answerTokens: Math.round(a * share) }, capped: true };
  }
  return { stats: { weak: n, promptTokens: p, answerTokens: a }, capped: false };
}

export function priceOf(t: Teacher): Prices { return { inputPer1m: t.inputPer1m, outputPer1m: t.outputPer1m }; }
export { estimateUsd };
