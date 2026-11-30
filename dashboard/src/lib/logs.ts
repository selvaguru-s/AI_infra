import "server-only";
import { createHash } from "node:crypto";
import { chQuery, type Params } from "@/lib/clickhouse";
import { isUseCaseFilter, NOT_LABELLED } from "@/lib/usecase";

export type LogRow = {
  request_id: string;
  created_at: string;
  status: number;
  error_code: string;
  api: string;
  stream: boolean;
  model_requested: string;
  model: string;
  provider: string;
  credential_source: string;
  key_prefix: string;
  tags: Record<string, string>;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  cost_usd: string;
  saved_cost_usd: string;
  latency_ms: number;
  ttft_ms: number | null;
  attempts: number;
  cache: string;
  outcome: string;
  route_trail: string;
  project_id: string;
  trace_id: string;
  session_id: string;
  use_case: string; // 3.11b: what the request is for ("" = not labelled)
  difficulty: number; // 1-5, 0 = not labelled
  language: string;
  filtered: string; // G1: Azure's content filter: "input" (prompt blocked), "output" (answer filtered or cut), "" (nothing)
  filter_detail: string; // the categories that fired, JSON like {"hate":"high"}
};

export type LogFilters = {
  range: "24h" | "7d" | "30d" | "custom";
  from?: string; // yyyy-mm-dd (custom)
  to?: string;
  model?: string;
  key?: string; // key prefix
  status?: "" | "ok" | "client" | "server" | "budget" | "ratelimit";
  provider?: string;
  cache?: "" | "hit" | "miss" | "bypass";
  tag?: string; // key=value
  minCost?: number; // USD
  scope: "project" | "org";
  session?: string; // X-Gateway-Session-Id
  useCase?: string; // 3.11b: a label from lib/usecase.ts, or "none" for requests without one
  trace?: string; // a trace id, or the caller's own X-Gateway-Trace-Id (mapped like the gateway does)
};

/** Same mapping as the gateway: a valid 32-hex trace id is used as is, any other caller id is hashed to 32 hex. */
export function normalizeTraceId(v: string): string | null {
  const t = v.trim();
  if (/^[0-9a-f]{32}$/i.test(t) && !/^0{32}$/.test(t)) return t.toLowerCase();
  if (!/^[A-Za-z0-9_.:\-]{1,64}$/.test(t)) return null;
  return createHash("sha256").update(t).digest("hex").slice(0, 32);
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN = /^[A-Za-z0-9_.\-:/ ]{1,100}$/;

/** Turns the URL query string into a validated filter object (anything odd is dropped, never passed on). */
export function parseFilters(sp: Record<string, string | string[] | undefined>): LogFilters {
  const range = (["24h", "7d", "30d", "custom"] as const).find((r) => r === one(sp.range)) ?? "24h";
  const f: LogFilters = { range, scope: one(sp.scope) === "org" ? "org" : "project" };
  if (range === "custom") {
    if (DATE.test(one(sp.from))) f.from = one(sp.from);
    if (DATE.test(one(sp.to))) f.to = one(sp.to);
  }
  const model = one(sp.model);
  if (TOKEN.test(model)) f.model = model;
  const key = one(sp.key);
  if (/^gw_(live|test)_[0-9a-f]{1,4}$/.test(key)) f.key = key;
  const provider = one(sp.provider);
  if (/^[a-z0-9_-]{1,40}$/.test(provider)) f.provider = provider;
  f.status = (["ok", "client", "server", "budget", "ratelimit"] as const).find((s) => s === one(sp.status)) ?? "";
  f.cache = (["hit", "miss", "bypass"] as const).find((s) => s === one(sp.cache)) ?? "";
  const tag = one(sp.tag);
  if (/^[A-Za-z0-9_.-]{1,40}=.{1,100}$/.test(tag)) f.tag = tag;
  const uc = one(sp.useCase);
  if (isUseCaseFilter(uc)) f.useCase = uc;
  const session = one(sp.session);
  if (/^[\x21-\x7e]{1,128}$/.test(session)) f.session = session;
  const trace = normalizeTraceId(one(sp.trace));
  if (trace) f.trace = trace;
  const min = Number(one(sp.minCost));
  if (one(sp.minCost) !== "" && Number.isFinite(min) && min >= 0 && min < 1e6) f.minCost = min;
  return f;
}

/** WHERE clause + typed parameters. The org condition is ALWAYS first and cannot be omitted. */
export function buildWhere(orgId: string, projectId: string | null, f: LogFilters, now: Date = new Date()): { where: string; params: Params } {
  const params: Params = { org: orgId };
  const w: string[] = ["org_id = {org:UUID}"];
  if (f.scope === "project" && projectId) {
    w.push("project_id = {project:UUID}");
    params.project = projectId;
  }
  const day = 86_400_000;
  let from: Date;
  let to: Date | null = null;
  if (f.range === "custom") {
    from = f.from ? new Date(`${f.from}T00:00:00Z`) : new Date(now.getTime() - 7 * day);
    to = f.to ? new Date(new Date(`${f.to}T00:00:00Z`).getTime() + day) : null; // end of the chosen day
  } else {
    from = new Date(now.getTime() - ({ "24h": 1, "7d": 7, "30d": 30 }[f.range]) * day);
  }
  w.push("created_at >= parseDateTime64BestEffort({from:String}, 3, 'UTC')");
  params.from = from.toISOString();
  if (to) {
    w.push("created_at < parseDateTime64BestEffort({to:String}, 3, 'UTC')");
    params.to = to.toISOString();
  }
  if (f.model) { w.push("model = {model:String}"); params.model = f.model; }
  if (f.key) { w.push("key_prefix = {key:String}"); params.key = f.key; }
  if (f.provider) { w.push("provider = {provider:String}"); params.provider = f.provider; }
  if (f.cache) { w.push("cache = {cache:String}"); params.cache = f.cache; }
  if (f.status === "ok") w.push("status < 400");
  if (f.status === "client") w.push("status >= 400 AND status < 500 AND status NOT IN (402, 429)");
  if (f.status === "server") w.push("status >= 500");
  if (f.status === "budget") w.push("status = 402");
  if (f.status === "ratelimit") w.push("status = 429");
  if (f.tag) {
    const i = f.tag.indexOf("=");
    w.push("tags[{tagk:String}] = {tagv:String}");
    params.tagk = f.tag.slice(0, i);
    params.tagv = f.tag.slice(i + 1);
  }
  if (f.useCase) { if (f.useCase === NOT_LABELLED) w.push("use_case = ''"); else { w.push("use_case = {usecase:String}"); params.usecase = f.useCase; } }
  if (f.session) { w.push("session_id = {session:String}"); params.session = f.session; }
  if (f.trace) { w.push("trace_id = {trace:String}"); params.trace = f.trace; }
  if (f.minCost !== undefined) { w.push("cost_usd >= {mincost:Decimal(18,8)}"); params.mincost = f.minCost.toFixed(8); }
  return { where: w.join(" AND "), params };
}

const COLS = `request_id, toString(created_at) AS created_at, status, error_code, api, stream, model_requested, model, provider, credential_source,
  key_prefix, tags, prompt_tokens, completion_tokens, cached_tokens, toString(cost_usd) AS cost_usd, toString(saved_cost_usd) AS saved_cost_usd,
  latency_ms, ttft_ms, attempts, cache, outcome, route_trail, toString(project_id) AS project_id, trace_id, session_id, use_case, difficulty, language, filtered, filter_detail`;

export const PAGE_SIZE = 50;

/** One page, newest first. `before` is the keyset cursor "created_at|request_id" of the last row of the previous page. */
export async function queryLogs(orgId: string, projectId: string | null, f: LogFilters, before: string | null, limit = PAGE_SIZE): Promise<{ rows: LogRow[]; next: string | null }> {
  const { where, params } = buildWhere(orgId, projectId, f);
  let cursor = "";
  if (before && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\|[A-Za-z0-9_\-]{1,64}$/.test(before)) {
    const [ts, id] = before.split("|");
    cursor = " AND (created_at, request_id) < (parseDateTime64BestEffort({cts:String}, 3, 'UTC'), {cid:String})";
    params.cts = ts;
    params.cid = id;
  }
  const rows = await chQuery<LogRow>(`SELECT ${COLS} FROM gateway.requests WHERE ${where}${cursor} ORDER BY created_at DESC, request_id DESC LIMIT ${limit + 1}`, params);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { rows: page, next: rows.length > limit && last ? `${last.created_at}|${last.request_id}` : null };
}

/** Values for the filter drop-downs (models, key prefixes, providers) seen in the selected window. */
export async function filterOptions(orgId: string, projectId: string | null, f: LogFilters): Promise<{ models: string[]; keys: string[]; providers: string[] }> {
  const { where, params } = buildWhere(orgId, projectId, { ...f, model: undefined, key: undefined, provider: undefined, status: "", cache: "", tag: undefined, minCost: undefined });
  const [m, k, p] = await Promise.all([
    chQuery<{ v: string }>(`SELECT model AS v FROM gateway.requests WHERE ${where} AND model != '' GROUP BY v ORDER BY v LIMIT 200`, params),
    chQuery<{ v: string }>(`SELECT key_prefix AS v FROM gateway.requests WHERE ${where} GROUP BY v ORDER BY v LIMIT 200`, params),
    chQuery<{ v: string }>(`SELECT provider AS v FROM gateway.requests WHERE ${where} AND provider != '' GROUP BY v ORDER BY v LIMIT 50`, params),
  ]);
  return { models: m.map((x) => x.v), keys: k.map((x) => x.v), providers: p.map((x) => x.v) };
}

export type LogDetail = { row: LogRow | null; request_body: string | null; response_body: string | null; truncated: boolean };

/** One request, only if it belongs to the org (the org condition is part of both queries). */
export async function logDetail(orgId: string, requestId: string): Promise<LogDetail> {
  if (!/^[A-Za-z0-9_\-]{1,64}$/.test(requestId)) return { row: null, request_body: null, response_body: null, truncated: false };
  const rows = await chQuery<LogRow>(`SELECT ${COLS} FROM gateway.requests WHERE org_id = {org:UUID} AND request_id = {id:String} LIMIT 1`, { org: orgId, id: requestId });
  if (rows.length === 0) return { row: null, request_body: null, response_body: null, truncated: false };
  const b = await chQuery<{ request_body: string; response_body: string; truncated: boolean }>(
    `SELECT request_body, response_body, truncated FROM gateway.request_bodies WHERE org_id = {org:UUID} AND request_id = {id:String} LIMIT 1`,
    { org: orgId, id: requestId },
  );
  return { row: rows[0], request_body: b[0]?.request_body ?? null, response_body: b[0]?.response_body ?? null, truncated: !!b[0]?.truncated };
}

// ---------------------------------------------------------------- CSV

/** Spreadsheet formula injection: a cell starting with = + - @ is read as a formula by Excel, so it is prefixed with '. */
function cell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADER = ["time_utc", "request_id", "status", "error_code", "api", "stream", "model_requested", "model", "provider", "credential_source", "key_prefix",
  "tags", "prompt_tokens", "completion_tokens", "cached_tokens", "cost_usd", "saved_cost_usd", "latency_ms", "ttft_ms", "failover_attempts", "cache", "outcome", "route_trail", "trace_id", "session_id", "use_case", "difficulty", "language"];

export function csvLine(r: LogRow): string {
  const tags = Object.entries(r.tags ?? {}).map(([k, v]) => `${k}=${v}`).join(";");
  return [r.created_at, r.request_id, r.status, r.error_code, r.api, r.stream, r.model_requested, r.model, r.provider, r.credential_source, r.key_prefix, tags,
    r.prompt_tokens, r.completion_tokens, r.cached_tokens, r.cost_usd, r.saved_cost_usd, r.latency_ms, r.ttft_ms, r.attempts, r.cache, r.outcome, r.route_trail, r.trace_id, r.session_id, r.use_case, r.difficulty, r.language].map(cell).join(",");
}

export const EXPORT_LIMIT = 50_000;

export async function exportCsv(orgId: string, projectId: string | null, f: LogFilters): Promise<string> {
  const { where, params } = buildWhere(orgId, projectId, f);
  const rows = await chQuery<LogRow>(`SELECT ${COLS} FROM gateway.requests WHERE ${where} ORDER BY created_at DESC, request_id DESC LIMIT ${EXPORT_LIMIT}`, params);
  return [CSV_HEADER.join(","), ...rows.map(csvLine)].join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- traces

export type SpanRow = { span_id: string; parent_span_id: string; name: string; start_us: number; duration_us: number; status: string; attrs: Record<string, string> };

/** The spans of one request, only if it belongs to the org. */
export async function traceSpans(orgId: string, requestId: string): Promise<SpanRow[]> {
  if (!/^[A-Za-z0-9_\-]{1,64}$/.test(requestId)) return [];
  return chQuery<SpanRow>(
    `SELECT span_id, parent_span_id, name, toUnixTimestamp64Micro(start_time) AS start_us, duration_us, status, attrs
     FROM gateway.spans WHERE org_id = {org:UUID} AND request_id = {id:String} ORDER BY start_time, span_id LIMIT 200`,
    { org: orgId, id: requestId },
  );
}
