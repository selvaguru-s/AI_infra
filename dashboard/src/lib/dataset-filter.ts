// Datasets sampled from the request log (module 3.8a): the filter, the ClickHouse query it becomes, and turning a stored
// request/response body into a dataset item. Pure (no server-only imports) so it is unit tested; lib/dataset-sample.ts runs it.

export const MAX_SAMPLE = 1000;
export const DEFAULT_SAMPLE = 100;
const MAX_ITEM_JSON = 100_000; // one item's messages; a longer conversation is skipped, not cut
const MAX_ANSWER = 100_000;

export type DatasetFilter = {
  model?: string; tag?: string; from?: string; to?: string; // from/to: YYYY-MM-DD (UTC, "to" inclusive)
  status: "ok" | "error" | "any"; feedback: "any" | "up" | "down"; size: number; seed: number;
};
export type ItemMessage = { role: string; content: unknown; [k: string]: unknown };
export type SampledItem = { input_messages: ItemMessage[]; original_answer: string | null; source_request_id: string | null; expected_answer?: string | null; label?: string | null };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads a filter from untrusted input (a form or JSON). Unknown shapes are refused with a plain-words reason. */
export function parseDatasetFilter(input: unknown, now: Date = new Date()): { ok: true; filter: DatasetFilter } | { ok: false; error: string } {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  const model = str("model"), tag = str("tag"), from = str("from"), to = str("to");
  if (model && !/^[a-z0-9@._:/-]{1,200}$/.test(model)) return { ok: false, error: "Model: use a model name like gpt-5-mini." };
  if (tag && !/^[A-Za-z0-9_.-]{1,40}=[^\s]{1,100}$/.test(tag)) return { ok: false, error: "Tag: use key=value, for example customer=acme." };
  if ((from && !DATE.test(from)) || (to && !DATE.test(to))) return { ok: false, error: "Dates: use YYYY-MM-DD." };
  if (from && to && from > to) return { ok: false, error: "The start date is after the end date." };
  const status = str("status") || "ok";
  if (!["ok", "error", "any"].includes(status)) return { ok: false, error: "Status: ok, error or any." };
  const feedback = str("feedback") || "any";
  if (!["any", "up", "down"].includes(feedback)) return { ok: false, error: "Feedback: any, up or down." };
  const size = o.size === undefined || o.size === "" ? DEFAULT_SAMPLE : Number(o.size);
  if (!Number.isInteger(size) || size < 1 || size > MAX_SAMPLE) return { ok: false, error: `Sample size: a whole number from 1 to ${MAX_SAMPLE}.` };
  const seed = Number.isInteger(o.seed) && (o.seed as number) >= 0 ? (o.seed as number) : Math.floor(now.getTime() % 2_147_483_647);
  return { ok: true, filter: { ...(model && { model }), ...(tag && { tag }), ...(from && { from }), ...(to && { to }), status: status as DatasetFilter["status"], feedback: feedback as DatasetFilter["feedback"], size, seed } };
}

/**
 * The sampling query. Org and project come from the verified session; every value is a typed parameter. Only requests whose
 * bodies were stored (store_bodies) and not cut short, that carry an answer, are candidates. The sample is pseudo-random but
 * repeatable: the same filter and seed pick the same requests. `feedbackIds` (from Postgres) restricts to rated requests.
 */
export function buildSampleQuery(orgId: string, projectId: string, f: DatasetFilter, feedbackIds: string[] | null, now: Date = new Date()): { sql: string; params: Record<string, string | number> } {
  const params: Record<string, string | number> = { org: orgId, project: projectId, seed: f.seed, size: f.size };
  const w = ["r.org_id = {org:UUID}", "r.project_id = {project:UUID}", "r.api IN ('chat', 'messages')", "r.source IN ('', 'app')", "b.truncated = 0", "b.response_body != ''"];
  const day = 86_400_000;
  params.from = f.from ? `${f.from}T00:00:00.000Z` : new Date(now.getTime() - 30 * day).toISOString();
  w.push("r.created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC')");
  if (f.to) { params.to = new Date(new Date(`${f.to}T00:00:00Z`).getTime() + day).toISOString(); w.push("r.created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')"); }
  if (f.status === "ok") w.push("r.status < 400");
  if (f.status === "error") w.push("r.status >= 400");
  if (f.model) { w.push("r.model = {model:String}"); params.model = f.model; }
  if (f.tag) {
    const i = f.tag.indexOf("=");
    w.push("r.tags[{tagk:String}] = {tagv:String}");
    params.tagk = f.tag.slice(0, i);
    params.tagv = f.tag.slice(i + 1);
  }
  if (feedbackIds) w.push(feedbackIds.length ? `r.request_id IN ({fb:Array(String)})` : "0");
  if (feedbackIds?.length) params.fb = `['${feedbackIds.join("','")}']`;
  const sql = `SELECT r.request_id AS request_id, r.api AS api, b.request_body AS request_body, b.response_body AS response_body
FROM gateway.requests AS r INNER JOIN gateway.request_bodies AS b ON b.org_id = r.org_id AND b.request_id = r.request_id
WHERE ${w.join(" AND ")}
ORDER BY cityHash64(r.request_id, {seed:UInt64}) LIMIT 1 BY r.request_id LIMIT {size:UInt32}`;
  return { sql, params };
}

const ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);

function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const p of content) {
    if (!p || typeof p !== "object" || (p as { type?: string }).type !== "text" || typeof (p as { text?: unknown }).text !== "string") return null; // images, tool use...
    parts.push((p as { text: string }).text);
  }
  return parts.join("\n");
}

function parse(s: string): Record<string, unknown> | null {
  try { const v = JSON.parse(s); return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; }
}

/** One stored request/response pair as a dataset item, or null when it cannot be replayed as plain chat. */
export function extractItem(api: string, requestId: string, requestBody: string, responseBody: string): SampledItem | null {
  const req = parse(requestBody), res = parse(responseBody);
  if (!req || !res) return null;
  let messages: ItemMessage[] = [];
  let answer: string | null = null;
  if (api === "chat") {
    if (!Array.isArray(req.messages)) return null;
    messages = req.messages as ItemMessage[];
    const choice = (res.choices as { message?: { content?: unknown } }[] | undefined)?.[0];
    answer = textOf(choice?.message?.content) ?? null;
  } else if (api === "messages") {
    if (!Array.isArray(req.messages)) return null;
    if (req.system !== undefined) {
      const s = textOf(req.system);
      if (s === null) return null;
      if (s.trim()) messages.push({ role: "system", content: s });
    }
    for (const m of req.messages as { role?: string; content?: unknown }[]) {
      const t = textOf(m?.content);
      if (t === null || !m?.role) return null;
      messages.push({ role: m.role, content: t });
    }
    answer = textOf(res.content);
  } else return null;
  if (messages.length === 0 || messages.length > 200 || messages.some((m) => !m || typeof m !== "object" || !ROLES.has(m.role))) return null;
  if (JSON.stringify(messages).length > MAX_ITEM_JSON) return null;
  return { input_messages: messages, original_answer: answer === null ? null : answer.slice(0, MAX_ANSWER), source_request_id: requestId };
}
