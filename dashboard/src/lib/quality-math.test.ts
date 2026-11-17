import { describe, expect, it } from "vitest";
import { avgText, change, changeText, emptyMonitor, lastDays, pivotDaily, statusInfo, topKeys, validateMonitor } from "./quality-math";

describe("chart shaping", () => {
  it("lists the last N UTC days oldest first, across a month boundary", () => {
    expect(lastDays(3, new Date("2026-12-01T05:00:00Z"))).toEqual(["2026-11-29", "2026-11-30", "2026-12-01"]);
  });
  it("pivots rows into one point per day with null gaps", () => {
    const days = ["2026-11-15", "2026-11-16", "2026-11-17"];
    const p = pivotDaily([{ day: "2026-11-15", key: "a", avg: 0.9, n: 4 }, { day: "2026-11-17", key: "a", avg: 0.8, n: 5 }, { day: "2026-11-16", key: "b", avg: 0.7, n: 2 }], ["a", "b"], days);
    expect(p).toEqual([{ day: "2026-11-15", a: 0.9, b: null }, { day: "2026-11-16", a: null, b: 0.7 }, { day: "2026-11-17", a: 0.8, b: null }]);
  });
  it("keeps the most scored keys", () => {
    const rows = [{ key: "a", n: 1 }, { key: "b", n: 50 }, { key: "a", n: 10 }, { key: "c", n: 20 }];
    expect(topKeys(rows, 2)).toEqual(["b", "c"]);
    expect(topKeys(rows)).toEqual(["b", "c", "a"]);
  });
  it("formats changes and averages", () => {
    expect(change(0.8, 0.9)).toBeCloseTo(-0.1, 10);
    expect(change(null, 0.9)).toBeNull();
    expect(changeText(-0.1)).toBe("-0.100");
    expect(changeText(0.0234)).toBe("+0.023");
    expect(changeText(null)).toBe("—");
    expect(avgText(0.84567)).toBe("0.846");
    expect(avgText(null)).toBe("—");
  });
});

describe("validateMonitor", () => {
  const ok = (o: object = {}) => validateMonitor({ ...emptyMonitor(), name: "Support quality", ...o });
  it("accepts the defaults and converts the percentage to a share", () => {
    const r = ok({ ratePct: "2.5", model: "gpt-5-mini", agent: "Support-Bot", tag: "team=support", dailyBudgetUsd: "0.5" });
    expect(r).toMatchObject({ ok: true, row: { name: "Support quality", sample_rate: 0.025, model: "gpt-5-mini", agent: "support-bot", tag: "team=support", daily_budget_usd: 0.5, rubric_kind: "correctness", judge_model: "gpt-5-mini", enabled: true } });
    expect(ok({ ratePct: "100" })).toMatchObject({ ok: true, row: { sample_rate: 1 } });
    expect(ok({ ratePct: "0.01" })).toMatchObject({ ok: true, row: { sample_rate: 0.0001 } });
  });
  it("leaves empty filters as null", () => {
    expect(ok()).toMatchObject({ ok: true, row: { model: null, agent: null, tag: null } });
  });
  it("refuses what the database would refuse, with a plain reason", () => {
    for (const bad of [{ name: "  " }, { name: "x".repeat(81) }, { ratePct: "0" }, { ratePct: "101" }, { ratePct: "abc" }, { dailyBudgetUsd: "0" }, { dailyBudgetUsd: "" },
      { model: "Bad Model!" }, { agent: "no spaces" }, { tag: "nokey" }, { judgeModel: "" }, { rubricKind: "custom", rubricText: "short" }, { rubricKind: "vibes" }]) {
      const r = ok(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error.length).toBeGreaterThan(10);
    }
  });
  it("takes a custom rubric text", () => {
    expect(ok({ rubricKind: "custom", rubricText: "Judge whether the tone is friendly." })).toMatchObject({ ok: true, row: { rubric_kind: "custom", rubric_text: "Judge whether the tone is friendly." } });
  });
});

describe("statusInfo", () => {
  it("explains the worker's status", () => {
    expect(statusInfo("ok", true)).toEqual({ label: "Running", tone: "good" });
    expect(statusInfo("ok", false).label).toBe("Paused by you");
    expect(statusInfo("paused_budget", true).tone).toBe("warn");
    expect(statusInfo("no_bodies", true).label).toBe("Needs stored prompts");
    expect(statusInfo("error", true).tone).toBe("bad");
  });
});
