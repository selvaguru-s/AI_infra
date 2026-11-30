import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/clickhouse", () => ({ chQuery: vi.fn() }));

import { buildWhere, csvLine, normalizeTraceId, parseFilters, type LogRow } from "./logs";

const ORG = "11111111-1111-1111-1111-111111111111";
const NOW = new Date("2026-11-14T12:00:00Z");

describe("parseFilters", () => {
  it("defaults to the last 24h of the current project", () => {
    expect(parseFilters({})).toMatchObject({ range: "24h", scope: "project", status: "", cache: "" });
  });
  it("drops anything that is not an expected shape", () => {
    const f = parseFilters({ range: "forever", model: "x'; DROP TABLE gateway.requests; --", key: "sk-123", status: "weird", tag: "no-equals", minCost: "abc", provider: "A B", from: "yesterday", cache: "maybe" });
    expect(f.range).toBe("24h");
    expect(f.model).toBeUndefined();
    expect(f.key).toBeUndefined();
    expect(f.status).toBe("");
    expect(f.tag).toBeUndefined();
    expect(f.minCost).toBeUndefined();
    expect(f.provider).toBeUndefined();
    expect(f.cache).toBe("");
  });
  it("accepts good values", () => {
    const f = parseFilters({ range: "custom", from: "2026-11-01", to: "2026-11-05", model: "gpt-5-mini", key: "gw_live_ab12", status: "budget", tag: "customer=acme corp", minCost: "0.5", scope: "org", cache: "hit", provider: "openai" });
    expect(f).toMatchObject({ range: "custom", from: "2026-11-01", to: "2026-11-05", model: "gpt-5-mini", key: "gw_live_ab12", status: "budget", tag: "customer=acme corp", minCost: 0.5, scope: "org", cache: "hit", provider: "openai" });
  });
});

describe("buildWhere", () => {
  it("ALWAYS filters by the org and never inlines a value", () => {
    const evil = parseFilters({ model: "gpt-5", tag: "customer=a' OR '1'='1" });
    const { where, params } = buildWhere(ORG, "22222222-2222-2222-2222-222222222222", evil, NOW);
    expect(where.startsWith("org_id = {org:UUID}")).toBe(true);
    expect(params.org).toBe(ORG);
    expect(where).not.toContain("1'='1");
    expect(where).not.toContain("gpt-5");
    expect(params.tagv).toBe("a' OR '1'='1"); // travels as a typed parameter only
  });
  it("scopes to the project unless the org scope is chosen", () => {
    expect(buildWhere(ORG, "p1", parseFilters({}), NOW).where).toContain("project_id = {project:UUID}");
    expect(buildWhere(ORG, "p1", parseFilters({ scope: "org" }), NOW).where).not.toContain("project_id");
    expect(buildWhere(ORG, null, parseFilters({}), NOW).where).not.toContain("project_id");
  });
  it("computes the time windows from the clock", () => {
    expect(buildWhere(ORG, null, parseFilters({ range: "7d" }), NOW).params.from).toBe("2026-11-07T12:00:00.000Z");
    const c = buildWhere(ORG, null, parseFilters({ range: "custom", from: "2026-11-01", to: "2026-11-05" }), NOW);
    expect(c.params.from).toBe("2026-11-01T00:00:00.000Z");
    expect(c.params.to).toBe("2026-11-06T00:00:00.000Z"); // the whole last day is included
  });
  it("maps status groups", () => {
    const sql = (s: string) => buildWhere(ORG, null, parseFilters({ status: s }), NOW).where;
    expect(sql("ok")).toContain("status < 400");
    expect(sql("server")).toContain("status >= 500");
    expect(sql("budget")).toContain("status = 402");
    expect(sql("ratelimit")).toContain("status = 429");
    expect(sql("client")).toContain("NOT IN (402, 429)");
  });
});

describe("use-case filter (module 3.11b)", () => {
  const ORG = "11111111-1111-1111-1111-111111111111";
  it("accepts a known label or none, and drops anything else", () => {
    expect(parseFilters({ useCase: "translation" }).useCase).toBe("translation");
    expect(parseFilters({ useCase: "none" }).useCase).toBe("none");
    expect(parseFilters({ useCase: "x'; DROP TABLE y; --" }).useCase).toBeUndefined();
    expect(parseFilters({ useCase: "made-up" }).useCase).toBeUndefined();
  });
  it("becomes a typed parameter, or a test for the empty label", () => {
    const a = buildWhere(ORG, null, parseFilters({ useCase: "code" }));
    expect(a.where).toContain("use_case = {usecase:String}");
    expect(a.params.usecase).toBe("code");
    expect(a.where).not.toContain("'code'");
    const b = buildWhere(ORG, null, parseFilters({ useCase: "none" }));
    expect(b.where).toContain("use_case = ''");
    expect(b.params.usecase).toBeUndefined();
    expect(buildWhere(ORG, null, parseFilters({})).where).not.toContain("use_case");
  });
  it("is exported in the CSV", () => {
    const r = csvLine({ request_id: "r", created_at: "t", status: 200, error_code: "", api: "chat", stream: false, model_requested: "m", model: "m", provider: "p", credential_source: "platform", key_prefix: "k", tags: {}, prompt_tokens: 1, completion_tokens: 1, cached_tokens: 0, cost_usd: "0", saved_cost_usd: "0", latency_ms: 1, ttft_ms: null, attempts: 1, cache: "", outcome: "", route_trail: "", project_id: "p", trace_id: "", session_id: "", use_case: "qa", difficulty: 3, language: "en", filtered: "", filter_detail: "" });
    expect(r.endsWith(",qa,3,en")).toBe(true);
  });
});

describe("csv", () => {
  const row = (over: Partial<LogRow>): LogRow => ({ request_id: "req_1", created_at: "2026-11-14 10:00:00.123", status: 200, error_code: "", api: "chat", stream: false, model_requested: "m", model: "m", provider: "openai",
    credential_source: "platform", key_prefix: "gw_live_ab12", tags: { team: "x", c: "a" }, trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", session_id: "s1", prompt_tokens: 1, completion_tokens: 2, cached_tokens: 0, cost_usd: "0.00001175", saved_cost_usd: "0",
    latency_ms: 5, ttft_ms: null, attempts: 1, cache: "miss", outcome: "", route_trail: "openai=ok", project_id: "p", use_case: "translation", difficulty: 2, language: "fr", filtered: "", filter_detail: "", ...over });
  it("escapes commas, quotes and newlines", () => {
    expect(csvLine(row({ error_code: 'a,"b"\nc' }))).toContain('"a,""b""\nc"');
  });
  it("neutralises spreadsheet formulas", () => {
    expect(csvLine(row({ model: "=HYPERLINK(\"http://evil\")" }))).toContain("\"'=HYPERLINK(");
    expect(csvLine(row({ error_code: "+cmd" }))).toContain(",'+cmd,");
  });
  it("renders tags and null ttft", () => {
    const l = csvLine(row({}));
    expect(l).toContain("team=x;c=a");
    expect(l).toContain(",5,,1,miss,");
    expect(l.endsWith("openai=ok,4bf92f3577b34da6a3ce929d0e0e4736,s1,translation,2,fr")).toBe(true);
  });
});

describe("trace and session filters", () => {
  it("normalises the caller's trace id exactly like the gateway", () => {
    expect(normalizeTraceId("4BF92F3577B34DA6A3CE929D0E0E4736")).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(normalizeTraceId("order-9001")).toMatch(/^[0-9a-f]{32}$/);
    expect(normalizeTraceId("order-9001")).toBe(normalizeTraceId("order-9001"));
    expect(normalizeTraceId("has space")).toBeNull();
    expect(normalizeTraceId("0".repeat(32))).toMatch(/^[0-9a-f]{32}$/); // all-zero is not a valid id: hashed
    expect(normalizeTraceId("")).toBeNull();
  });
  it("filters are typed parameters", () => {
    const f = parseFilters({ session: "agent-run-42", trace: "order-9001" });
    const { where, params } = buildWhere(ORG, null, f, NOW);
    expect(where).toContain("session_id = {session:String}");
    expect(where).toContain("trace_id = {trace:String}");
    expect(params.session).toBe("agent-run-42");
    expect(params.trace).toBe(normalizeTraceId("order-9001"));
    expect(parseFilters({ session: "has space" }).session).toBeUndefined();
    expect(parseFilters({ session: "x'; DROP" }).session).toBeUndefined();
  });
});
