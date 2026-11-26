import { describe, expect, it } from "vitest";
import { buildSampleWhere, hasSampleFilters, maskCountsText, parseSampleFilters, previewOf, toJsonl, toJsonlLine } from "./training-samples";

const ORG = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const PROJ = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
const msgs = JSON.stringify([{ role: "system", content: "Be terse." }, { role: "user", content: "mail [EMAIL]" }]);

describe("parseSampleFilters", () => {
  it("defaults to the last 30 days and nothing else", () => {
    expect(parseSampleFilters({})).toEqual({ range: "30d", api: "", thumbs: "" });
    expect(hasSampleFilters(parseSampleFilters({}))).toBe(false);
  });
  it("keeps valid values and drops odd ones", () => {
    const f = parseSampleFilters({ range: "custom", from: "2026-11-01", to: "bad", model: "gpt-5-mini", useCase: "qa'; DROP", api: "messages", minScore: "0.8", thumbs: "up" });
    expect(f).toEqual({ range: "custom", from: "2026-11-01", model: "gpt-5-mini", api: "messages", minScore: 0.8, thumbs: "up" });
    expect(parseSampleFilters({ api: "embeddings", minScore: "2", thumbs: "sideways", range: "year" })).toEqual({ range: "30d", api: "", thumbs: "" });
    expect(hasSampleFilters(f)).toBe(true);
  });
  it("minScore 0 is a real filter", () => {
    expect(parseSampleFilters({ minScore: "0" }).minScore).toBe(0);
  });
});

describe("buildSampleWhere", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  it("always starts with the org and the project and never takes them from the filters", () => {
    const { where, params } = buildSampleWhere(ORG, PROJ, parseSampleFilters({}), now);
    expect(where.startsWith("s.org_id = {org:UUID} AND s.project_id = {project:UUID}")).toBe(true);
    expect(params.org).toBe(ORG);
    expect(params.project).toBe(PROJ);
    expect(params.from).toBe("2026-10-27T12:00:00.000Z");
  });
  it("turns every filter into a typed parameter, never into text", () => {
    const f = parseSampleFilters({ model: "gpt-5-mini", useCase: "qa", api: "chat", minScore: "0.5" });
    const { where, params } = buildSampleWhere(ORG, PROJ, f, now);
    expect(where).toContain("s.model = {model:String}");
    expect(where).toContain("s.use_case = {usecase:String}");
    expect(where).toContain("s.api = {api:String}");
    expect(where).toContain("q.score >= {minscore:Float64}");
    expect(where).not.toContain("gpt-5-mini");
    expect(params).toMatchObject({ model: "gpt-5-mini", usecase: "qa", api: "chat", minscore: 0.5 });
  });
  it("a custom range ends at the end of the chosen day", () => {
    const { where, params } = buildSampleWhere(ORG, PROJ, parseSampleFilters({ range: "custom", from: "2026-11-01", to: "2026-11-05" }), now);
    expect(where).toContain("s.created_at < parseDateTime64BestEffort({to:String}");
    expect(params.from).toBe("2026-11-01T00:00:00.000Z");
    expect(params.to).toBe("2026-11-06T00:00:00.000Z");
  });
  it("the thumbs filter passes only well-formed request ids, and matches nothing when there are none", () => {
    const ok = "req_0123456789abcdef01234567";
    const { where, params } = buildSampleWhere(ORG, PROJ, parseSampleFilters({}), now, [ok, "x' OR '1'='1", "req_short"]);
    expect(where).toContain("s.request_id IN {thumbids:Array(String)}");
    expect(params.thumbids).toBe(`['${ok}']`);
    const none = buildSampleWhere(ORG, PROJ, parseSampleFilters({}), now, []);
    expect(none.where.endsWith("AND 0")).toBe(true);
    expect(none.params.thumbids).toBeUndefined();
  });
});

describe("toJsonl", () => {
  it("writes the OpenAI fine-tuning shape: the conversation plus the assistant answer", () => {
    const line = toJsonlLine({ messages: msgs, answer: "sent to [EMAIL]" });
    expect(JSON.parse(line!)).toEqual({ messages: [{ role: "system", content: "Be terse." }, { role: "user", content: "mail [EMAIL]" }, { role: "assistant", content: "sent to [EMAIL]" }] });
    expect(line).not.toContain("\n");
  });
  it("skips samples that cannot be training examples", () => {
    expect(toJsonlLine({ messages: "not json", answer: "a" })).toBeNull();
    expect(toJsonlLine({ messages: "[]", answer: "a" })).toBeNull();
    expect(toJsonlLine({ messages: msgs, answer: "  " })).toBeNull();
    expect(toJsonlLine({ messages: JSON.stringify([{ role: "tool", content: "x" }]), answer: "a" })).toBeNull();
    expect(toJsonlLine({ messages: JSON.stringify([{ role: "user", content: 5 }]), answer: "a" })).toBeNull();
    expect(toJsonlLine({ messages: JSON.stringify([{ role: "user", content: "q" }, { role: "assistant", content: "a" }]), answer: "b" })).toBeNull(); // does not end with a user turn
  });
  it("counts the lines and the skipped rows, and every line parses on its own", () => {
    const r = toJsonl([{ messages: msgs, answer: "a" }, { messages: "x", answer: "b" }, { messages: msgs, answer: 'say "hi"\nthen go' }]);
    expect(r.lines).toBe(2);
    expect(r.skipped).toBe(1);
    const lines = r.text.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(JSON.parse(l).messages.at(-1).role).toBe("assistant");
    expect(JSON.parse(lines[1]).messages.at(-1).content).toBe('say "hi"\nthen go');
    expect(toJsonl([]).text).toBe("");
  });
});

describe("previewOf and maskCountsText", () => {
  it("shows the last user message and shortens long text", () => {
    const long = "word ".repeat(100);
    const p = previewOf({ messages: JSON.stringify([{ role: "user", content: "first" }, { role: "assistant", content: "x" }, { role: "user", content: long }]), answer: "ok\n  done" }, 40);
    expect(p.prompt.length).toBeLessThanOrEqual(40);
    expect(p.prompt.endsWith("…")).toBe(true);
    expect(p.answer).toBe("ok done");
    expect(previewOf({ messages: "oops", answer: "a" }).prompt).toBe("");
  });
  it("says what was masked in plain words, most first", () => {
    expect(maskCountsText({ email: 12, secret: 3, card: 0, phone: 20 })).toBe("20 phone numbers, 12 emails, 3 secrets and keys");
    expect(maskCountsText({})).toBe("");
    expect(maskCountsText({ other: 2 })).toBe("2 other");
  });
});
