import { describe, expect, it } from "vitest";
import { explainWinner, failedOver, parseRouting, summarize, type RoutingRow } from "./routing-math";

const stored = JSON.stringify({
  task: "extraction", task_source: "rule", difficulty: 2, goal: "cost", floor: 0.828, chosen: "gpt-5-mini", sticky: false, session: "header", prompt_tokens: 30, expected_output_tokens: 100, took_ms: 3,
  ranked: [{ model: "gpt-5-mini", score: 0.031, quality: 0.92, quality_source: "tenant", samples: 60, est_cost_usd: 0.0002, p95_ms: 850 }, { model: "gpt-5-nano", score: 0, quality: 0.9, quality_source: "baseline", est_cost_usd: 0.00005 }],
  dropped: [{ Model: "deepseek-chat", Reason: "no vision support" }],
});

describe("parseRouting", () => {
  it("reads what the gateway stores", () => {
    const d = parseRouting(stored)!;
    expect(d).toMatchObject({ task: "extraction", goal: "cost", chosen: "gpt-5-mini", floor: 0.828, sticky: false, session: "header", promptTokens: 30, expectedOutputTokens: 100, tookMs: 3 });
    expect(d.ranked).toHaveLength(2);
    expect(d.ranked[0]).toMatchObject({ model: "gpt-5-mini", qualitySource: "tenant", samples: 60, p95Ms: 850 });
    expect(d.ranked[1]).toMatchObject({ qualitySource: "baseline", samples: 0, p95Ms: null });
    expect(d.dropped).toEqual([{ model: "deepseek-chat", reason: "no vision support" }]);
  });
  it("accepts an already parsed object (the dry run)", () => expect(parseRouting(JSON.parse(stored))?.chosen).toBe("gpt-5-mini"));
  it("never throws on bad input", () => {
    for (const bad of ["", "   ", "not json", "null", "[]", "42", '{"chosen":""}', '{"chosen":"x"}', '{"chosen":5,"ranked":[]}', undefined, null, 7]) expect(parseRouting(bad)).toBeNull();
    const d = parseRouting('{"chosen":"m","ranked":[{"nope":1},{"model":"a","score":"x"},5],"dropped":[1,{"Model":2}],"floor":"high"}')!;
    expect(d.ranked).toEqual([{ model: "a", score: 0, quality: 0, qualitySource: "baseline", samples: 0, costUsd: 0, p95Ms: null }]);
    expect(d.dropped).toEqual([]);
    expect(d).toMatchObject({ floor: 0, task: "general", goal: "balanced" });
  });
});

describe("explainWinner", () => {
  it("names the winner and the runner-up", () => expect(explainWinner(parseRouting(stored)!)).toBe("gpt-5-mini scored highest (gpt-5-mini 0.03, next gpt-5-nano 0.00)."));
  it("says when the session kept the model", () => expect(explainWinner({ ...parseRouting(stored)!, sticky: true })).toContain("kept because this session already uses it"));
  it("handles a single survivor and none", () => {
    const d = parseRouting(stored)!;
    expect(explainWinner({ ...d, ranked: d.ranked.slice(0, 1) })).toContain("only model left after the filters");
    expect(explainWinner({ ...d, ranked: [] })).toBe("gpt-5-mini was the only model left.");
  });
});

describe("summaries", () => {
  const row = (o: Partial<RoutingRow> & { chosen?: string; sticky?: boolean }): RoutingRow => ({
    requestId: "r", at: "", agent: "", servedModel: o.servedModel ?? o.chosen ?? "a", status: o.status ?? 200, latencyMs: 1, costUsd: 0,
    decision: o.chosen ? { ...parseRouting(stored)!, chosen: o.chosen, sticky: o.sticky ?? false } : null,
  });
  it("counts failovers, same-session requests, errors and models", () => {
    const rows = [row({ chosen: "a" }), row({ chosen: "a", sticky: true }), row({ chosen: "b", servedModel: "c" }), row({ chosen: "a", status: 500 }), row({})];
    expect(failedOver(rows[2])).toBe(true);
    expect(failedOver(rows[0])).toBe(false);
    expect(failedOver(rows[4])).toBe(false); // no decision: nothing to compare
    expect(summarize(rows)).toEqual({ requests: 5, failovers: 1, sticky: 1, errors: 1, byModel: [{ model: "a", requests: 4 }, { model: "b", requests: 1 }] });
    expect(summarize([])).toEqual({ requests: 0, failovers: 0, sticky: 0, errors: 0, byModel: [] });
  });
});
