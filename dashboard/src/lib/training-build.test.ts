import { describe, expect, it } from "vitest";
import { buildFormProblem, buildParams, DEFAULT_BUILD_FORM, filtersSentence, isActive, removedLines, reportAddsUp } from "./training-build";
import { parseSampleFilters } from "./training-samples";

const F = DEFAULT_BUILD_FORM;
describe("buildFormProblem", () => {
  it("accepts the defaults", () => expect(buildFormProblem(F)).toBeNull());
  it("explains each mistake in plain words", () => {
    expect(buildFormProblem({ ...F, name: "  " })).toMatch(/name/);
    expect(buildFormProblem({ ...F, name: "x".repeat(101) })).toMatch(/name/);
    expect(buildFormProblem({ ...F, maxItems: "0" })).toMatch(/1 to 20,000/);
    expect(buildFormProblem({ ...F, maxItems: "20001" })).toMatch(/1 to 20,000/);
    expect(buildFormProblem({ ...F, maxItems: "1.5" })).toMatch(/whole number/);
    expect(buildFormProblem({ ...F, minScore: "1.5" })).toMatch(/0 to 1/);
    expect(buildFormProblem({ ...F, minScore: "abc" })).toMatch(/0 to 1/);
    expect(buildFormProblem({ ...F, minScore: "" })).toBeNull();
    expect(buildFormProblem({ ...F, minScore: "0" })).toBeNull();
  });
});

describe("buildParams", () => {
  it("carries the page's filters and the dialog's options", () => {
    const filters = parseSampleFilters({ range: "7d", model: "gpt-5-mini", useCase: "qa", api: "chat" });
    expect(buildParams({ ...F, maxItems: "100", minScore: "0.8", balance: false }, filters)).toEqual({
      range: "7d", drop_thumbs_down: true, dedupe: true, near_dedupe: true, balance: false, held_out: true, max_items: 100, model: "gpt-5-mini", use_case: "qa", api: "chat", min_score: 0.8,
    });
  });
  it("a custom range sends its dates; the 'score at least' filter carries over unless the dialog sets one", () => {
    const filters = parseSampleFilters({ range: "custom", from: "2026-11-01", to: "2026-11-05", minScore: "0.6" });
    const p = buildParams(F, filters);
    expect(p).toMatchObject({ range: "custom", from: "2026-11-01", to: "2026-11-05", min_score: 0.6 });
    expect(buildParams({ ...F, minScore: "0.9" }, filters).min_score).toBe(0.9);
    expect(buildParams(F, parseSampleFilters({})).min_score).toBeUndefined();
  });
  it("the thumbs-up filter means only thumbs-up, and then thumbs-down needs no separate removal", () => {
    expect(buildParams(F, parseSampleFilters({ thumbs: "up" }))).toMatchObject({ only_thumbs_up: true, drop_thumbs_down: false });
    expect(buildParams(F, parseSampleFilters({ thumbs: "down" })).only_thumbs_up).toBeUndefined();
  });
});

describe("filtersSentence", () => {
  it("lists only what narrows the build", () => {
    expect(filtersSentence(parseSampleFilters({}))).toBe("the last 30 days");
    expect(filtersSentence(parseSampleFilters({ range: "7d", model: "m", minScore: "0.5", thumbs: "up" }))).toBe("the last 7 days, model m, score at least 0.5, thumbs-up only");
  });
});

describe("report helpers", () => {
  it("says what was removed in plain words, biggest first, and skips zeros", () => {
    expect(removedLines({ duplicate: 2, thumbs_down: 3, low_score: 0, over_limit: 1000 })).toEqual(["1,000 did not fit under the limit", "3 had a thumbs-down", "2 were exact duplicates"]);
    expect(removedLines({ something_new: 4 })).toEqual(["4 removed (something_new)"]);
  });
  it("checks that read = kept + removed", () => {
    expect(reportAddsUp({ read: 33, kept: 24, removed: { a: 3, b: 6 } })).toBe(true);
    expect(reportAddsUp({ read: 33, kept: 24, removed: { a: 3 } })).toBe(false);
  });
  it("knows which statuses keep the page refreshing", () => {
    expect([isActive("queued"), isActive("running"), isActive("done"), isActive("failed")]).toEqual([true, true, false, false]);
  });
});
