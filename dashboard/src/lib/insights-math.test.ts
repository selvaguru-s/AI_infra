import { describe, expect, it } from "vitest";
import { buildInsights, frontierTinySavings, inputShare, isFrontier, money, perMonth, providerCachingSavings, repeatSavings } from "./insights-math";

const off = new Set(["p1"]);
describe("insights math", () => {
  it("repeats: n-1 of n copies are saveable, only where the cache is off and n >= 3", () => {
    const r = repeatSavings([
      { project_id: "p1", model: "m", prompt_hash: "a", n: 4, cost: 0.4 }, // 0.3
      { project_id: "p1", model: "m", prompt_hash: "b", n: 2, cost: 9 },   // too few
      { project_id: "p2", model: "m", prompt_hash: "c", n: 10, cost: 9 },  // cache already on
    ], off);
    expect(r.usd).toBeCloseTo(0.3, 10);
    expect(r.requests).toBe(3);
  });
  it("input share splits cost with output priced 4x", () => {
    expect(inputShare(2000, 250)).toBeCloseTo(2000 / 3000, 10);
    expect(inputShare(0, 0)).toBe(0);
  });
  it("provider caching: half of the input share, min 5 requests", () => {
    const r = providerCachingSavings([
      { project_id: "p1", model: "m", system_hash: "s", n: 10, pt: 20000, ct: 2500, cost: 1 },
      { project_id: "p1", model: "m", system_hash: "t", n: 4, pt: 9000, ct: 1, cost: 5 },
    ]);
    expect(r.usd).toBeCloseTo(1 * (20000 / 30000) * 0.5, 10);
    expect(r.requests).toBe(10);
  });
  it("frontier detection ignores small models", () => {
    expect(isFrontier("gpt-5")).toBe(true);
    expect(isFrontier("gpt-5-mini")).toBe(false);
    expect(isFrontier("claude-haiku-5-5")).toBe(false);
    expect(frontierTinySavings([{ project_id: "p", model: "gpt-5", n: 20, cost: 2 }, { project_id: "p", model: "gpt-5-nano", n: 20, cost: 2 }]).usd).toBeCloseTo(1.6, 10);
  });
  it("buildInsights returns only applicable cards, biggest first", () => {
    const cards = buildInsights({
      repeats: [{ project_id: "p1", model: "m", prompt_hash: "a", n: 4, cost: 0.4 }], longSystem: [], maxTokens: [{ project_id: "p1", model: "m", n: 6, req: 6000, ct: 60 }],
      tiny: [{ project_id: "p1", model: "gpt-5", n: 10, cost: 1 }], retries: null, billedErrors: { n: 2, cost: 0.05 }, cacheOffProjects: off,
    });
    expect(cards.map((c) => c.kind)).toEqual(["frontier-tiny", "repeat-prompts", "billed-errors", "max-tokens"]);
    expect(cards[0].usdPerMonth).toBeCloseTo(0.8, 10);
    expect(buildInsights({ repeats: [], longSystem: [], maxTokens: [], tiny: [], retries: null, billedErrors: null, cacheOffProjects: off })).toEqual([]);
  });
  it("perMonth and money format", () => {
    expect(perMonth(3, 30)).toBe(3);
    expect(perMonth(3, 15)).toBe(6);
    expect(money(null)).toBe("—");
    expect(money(0.001)).toBe("<$0.01");
    expect(money(1234.5)).toBe("$1,234.50");
  });
});
