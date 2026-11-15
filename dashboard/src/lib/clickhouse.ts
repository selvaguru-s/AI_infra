import "server-only";

/**
 * ClickHouse access for the dashboard. SERVER ONLY. ClickHouse has no row-level security, so tenant isolation is done HERE:
 * every query built in src/lib/logs.ts takes the org id from the verified Supabase session (never from the browser) and
 * puts `org_id = {org:UUID}` in the WHERE clause; every value is a typed query parameter (never string-concatenated).
 * `readonly=2` makes the server refuse any write even if a bug built the wrong statement. In production also use a
 * dedicated read-only ClickHouse user for CLICKHOUSE_USER.
 */
const URL_ = process.env.CLICKHOUSE_URL ?? "http://localhost:8123";

export type Params = Record<string, string | number>;

export async function chQuery<T = Record<string, unknown>>(sql: string, params: Params = {}): Promise<T[]> {
  const qs = new URLSearchParams({
    default_format: "JSONEachRow",
    readonly: "2",
    max_execution_time: "20",
    prefer_column_name_to_alias: "1", // our SELECT aliases (toString(created_at) AS created_at) must never shadow real columns in WHERE/ORDER BY
    max_result_rows: "100000",
    result_overflow_mode: "break",
    output_format_json_quote_64bit_integers: "0",
  });
  for (const [k, v] of Object.entries(params)) qs.set(`param_${k}`, String(v));
  const headers: Record<string, string> = {};
  if (process.env.CLICKHOUSE_USER) {
    headers["X-ClickHouse-User"] = process.env.CLICKHOUSE_USER;
    headers["X-ClickHouse-Key"] = process.env.CLICKHOUSE_PASSWORD ?? "";
  }
  const res = await fetch(`${URL_.replace(/\/$/, "")}/?${qs}`, { method: "POST", body: sql, headers, cache: "no-store" });
  const text = await res.text();
  if (!res.ok) throw new Error(`ClickHouse error ${res.status}: ${text.slice(0, 300)}`);
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}
