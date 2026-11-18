import { describe, expect, it } from "vitest";
import { daysRunning, trialMonitors, trialVerdict } from "./trial-math";

const side = (n: number, avg: number | null) => ({ n, avg });

describe("trialVerdict", () => {
  it("keeps collecting until a week has passed and both sides have 30 judged answers", () => {
    expect(trialVerdict(side(50, 0.9), side(50, 0.9), 3).state).toBe("collecting");
    expect(trialVerdict(side(50, 0.9), side(50, 0.9), 3).text).toContain("4 more days");
    expect(trialVerdict(side(29, 0.9), side(50, 0.9), 8).text).toContain("1 more judged answers from the new model");
    expect(trialVerdict(side(50, 0.9), side(0, null), 8).text).toContain("30 more judged answers from the current model");
    expect(trialVerdict(side(0, null), side(0, null), 0).delta).toBeNull();
    expect(trialVerdict(side(50, 0.9), side(50, 0.88), 6).delta).toBeCloseTo(0.02, 12); // numbers are shown while collecting
  });
  it("says good when the candidate is at most 0.02 lower, worse beyond that", () => {
    expect(trialVerdict(side(40, 0.93), side(400, 0.94), 7).state).toBe("good");
    expect(trialVerdict(side(40, 0.92), side(400, 0.94), 7).state).toBe("good"); // exactly 0.02 lower is accepted
    expect(trialVerdict(side(40, 0.9199), side(400, 0.94), 7).state).toBe("worse");
    expect(trialVerdict(side(40, 0.97), side(400, 0.94), 7).text).toBe("The new model scored 0.97 against 0.94: as good or better.");
    expect(trialVerdict(side(40, 0.85), side(400, 0.94), 9).text).toBe("The new model scored 0.85 against 0.94: 0.09 lower, more than the 0.02 you accept.");
  });
});

describe("trial helpers", () => {
  it("counts whole days, up to the end when the trial is finished", () => {
    const start = "2026-11-01T00:00:00Z";
    expect(daysRunning({ startedAt: start, endedAt: null }, new Date("2026-11-08T23:00:00Z"))).toBe(7);
    expect(daysRunning({ startedAt: start, endedAt: "2026-11-03T12:00:00Z" }, new Date("2026-12-01T00:00:00Z"))).toBe(2);
    expect(daysRunning({ startedAt: start, endedAt: null }, new Date("2026-10-30T00:00:00Z"))).toBe(0);
  });
  it("builds a monitor for the candidate's tagged traffic and one for the current model", () => {
    const m = trialMonitors("0123456789abcdef", "gpt-5", "gpt-5-mini");
    expect(m.canary).toMatchObject({ name: "Trial: gpt-5-mini", tag: "canary_rule=01234567", model: "", ratePct: "50" });
    expect(m.baseline).toMatchObject({ name: "Trial baseline: gpt-5", model: "gpt-5", tag: "", ratePct: "5" });
  });
});
