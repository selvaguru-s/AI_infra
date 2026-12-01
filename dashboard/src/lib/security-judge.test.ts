import { describe, expect, it } from "vitest";
import { DEFAULT_JUDGE, judgeProblem, parseJudge, sameJudge } from "./security-judge";

describe("second opinion settings", () => {
  it("reads a stored row and falls back safely", () => {
    expect(parseJudge(null)).toEqual(DEFAULT_JUDGE);
    expect(parseJudge({ enabled: true, daily_budget_usd: "2.5000", model: "gpt-5-mini" })).toEqual({ enabled: true, budgetUsd: 2.5, model: "gpt-5-mini" });
    expect(parseJudge({ enabled: "yes", daily_budget_usd: "nope", model: 5 })).toEqual({ enabled: false, budgetUsd: 1, model: "" });
    expect(parseJudge({ enabled: true, daily_budget_usd: 5000, model: "" }).budgetUsd).toBe(1);
  });
  it("explains the usual mistakes", () => {
    expect(judgeProblem("2", "")).toBeNull();
    expect(judgeProblem("0.01", "gpt-5-mini")).toBeNull();
    expect(judgeProblem("1000", "azure/gpt-4.1")).toBeNull();
    for (const bad of ["", "abc", "0", "0.001", "1001", "-1"]) expect(judgeProblem(bad, ""), bad).toMatch(/between 0.01 and 1,000/);
    expect(judgeProblem("1", "Not A Model")).toMatch(/model id/);
  });
  it("tells whether anything changed", () => {
    expect(sameJudge(DEFAULT_JUDGE, { ...DEFAULT_JUDGE, model: "  " })).toBe(true);
    expect(sameJudge(DEFAULT_JUDGE, { ...DEFAULT_JUDGE, enabled: true })).toBe(false);
    expect(sameJudge(DEFAULT_JUDGE, { ...DEFAULT_JUDGE, budgetUsd: 2 })).toBe(false);
  });
});
