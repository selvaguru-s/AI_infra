import { describe, expect, it } from "vitest";
import { buildSampleQuery, extractItem, MAX_SAMPLE, parseDatasetFilter } from "./dataset-filter";

const NOW = new Date("2026-11-17T12:00:00Z");
const ORG = "11111111-1111-1111-1111-111111111111", PROJ = "22222222-2222-2222-2222-222222222222";

describe("parseDatasetFilter", () => {
  it("defaults", () => {
    const r = parseDatasetFilter({}, NOW);
    expect(r).toMatchObject({ ok: true, filter: { status: "ok", feedback: "any", size: 100 } });
  });
  it("accepts a full filter and keeps a given seed", () => {
    const r = parseDatasetFilter({ model: "gpt-5-mini", tag: "customer=acme", from: "2026-11-01", to: "2026-11-10", status: "any", feedback: "down", size: "500", seed: 7 }, NOW);
    expect(r).toEqual({ ok: true, filter: { model: "gpt-5-mini", tag: "customer=acme", from: "2026-11-01", to: "2026-11-10", status: "any", feedback: "down", size: 500, seed: 7 } });
  });
  it("refuses bad input with a reason", () => {
    for (const bad of [{ model: "x'; DROP" }, { tag: "nokey" }, { from: "yesterday" }, { from: "2026-12-01", to: "2026-11-01" }, { status: "weird" }, { feedback: "meh" }, { size: 0 }, { size: MAX_SAMPLE + 1 }, { size: 2.5 }]) {
      const r = parseDatasetFilter(bad, NOW);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("buildSampleQuery", () => {
  const f = (o = {}) => { const r = parseDatasetFilter({ seed: 3, ...o }, NOW); if (!r.ok) throw new Error(r.error); return r.filter; };
  it("is scoped to the org and project with typed parameters only", () => {
    const { sql, params } = buildSampleQuery(ORG, PROJ, f({ model: "gpt-5-mini", tag: "team=a" }), null, NOW);
    expect(sql).toContain("r.org_id = {org:UUID}");
    expect(sql).toContain("r.project_id = {project:UUID}");
    expect(sql).toContain("b.truncated = 0");
    expect(sql).toContain("r.status < 400");
    expect(sql).toContain("ORDER BY cityHash64(r.request_id, {seed:UInt64})");
    expect(sql).not.toContain("gpt-5-mini"); // values are parameters, never in the text
    expect(params).toMatchObject({ org: ORG, project: PROJ, model: "gpt-5-mini", tagk: "team", tagv: "a", seed: 3, size: 100 });
    expect(params.from).toBe("2026-10-18T12:00:00.000Z"); // default: the last 30 days
  });
  it("status, dates and feedback ids", () => {
    const q = buildSampleQuery(ORG, PROJ, f({ status: "error", from: "2026-11-01", to: "2026-11-10" }), ["req_a", "req_b"], NOW);
    expect(q.sql).toContain("r.status >= 400");
    expect(q.sql).toContain("r.request_id IN ({fb:Array(String)})");
    expect(q.params.fb).toBe("['req_a','req_b']");
    expect(q.params.to).toBe("2026-11-11T00:00:00.000Z"); // the end day is inclusive
    expect(buildSampleQuery(ORG, PROJ, f({ status: "any" }), null, NOW).sql).not.toContain("r.status");
    expect(buildSampleQuery(ORG, PROJ, f(), [], NOW).sql).toContain("AND 0"); // rated-only, nothing rated -> nothing
  });
});

describe("extractItem", () => {
  it("chat", () => {
    const it = extractItem("chat", "req_1", JSON.stringify({ model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "Q" }] }), JSON.stringify({ choices: [{ message: { role: "assistant", content: "A" } }] }));
    expect(it).toEqual({ input_messages: [{ role: "system", content: "S" }, { role: "user", content: "Q" }], original_answer: "A", source_request_id: "req_1" });
  });
  it("anthropic messages: system string and text blocks become plain messages", () => {
    const it = extractItem("messages", "req_2", JSON.stringify({ system: [{ type: "text", text: "Be brief" }], messages: [{ role: "user", content: [{ type: "text", text: "Hi" }, { type: "text", text: "there" }] }] }), JSON.stringify({ content: [{ type: "text", text: "Hello" }] }));
    expect(it).toEqual({ input_messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hi\nthere" }], original_answer: "Hello", source_request_id: "req_2" });
  });
  it("skips what cannot be replayed as plain chat", () => {
    const ok = JSON.stringify({ choices: [{ message: { content: "A" } }] });
    expect(extractItem("chat", "r", "not json", ok)).toBeNull();
    expect(extractItem("chat", "r", JSON.stringify({ messages: [] }), ok)).toBeNull();
    expect(extractItem("chat", "r", JSON.stringify({ messages: [{ role: "alien", content: "x" }] }), ok)).toBeNull();
    expect(extractItem("messages", "r", JSON.stringify({ messages: [{ role: "user", content: [{ type: "image", source: {} }] }] }), ok)).toBeNull();
    expect(extractItem("embeddings", "r", "{}", "{}")).toBeNull();
    expect(extractItem("chat", "r", JSON.stringify({ messages: [{ role: "user", content: "x".repeat(150_000) }] }), ok)).toBeNull();
  });
  it("keeps an item whose answer is not plain text (null answer)", () => {
    const it = extractItem("chat", "r", JSON.stringify({ messages: [{ role: "user", content: "x" }] }), JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{}] } }] }));
    expect(it?.original_answer).toBeNull();
  });
});
