import { describe, expect, it } from "vitest";
import { estimateSavings, savingsDetail, savingsHeadline } from "./savings-own-model";

// Hand calculation: 1,000,000 prompt + 500,000 completion tokens cost $10 now. On a base model at $0.40 in / $1.20 out per 1M:
// own = 1 * 0.40 + 0.5 * 1.20 = $1.00. Saved $9.00 a month. Training $18 pays back in 2.0 months.
const traffic = { requests: 1000, promptTokens: 1_000_000, completionTokens: 500_000, costUsd: 10 };

describe("estimateSavings", () => {
  it("matches the hand calculation", () => {
    const s = estimateSavings(traffic, { input: 0.4, output: 1.2 }, 18);
    expect(s).toEqual({ kind: "ok", requests: 1000, nowMonthly: 10, ownMonthly: 1, savedMonthly: 9, cheaper: true, trainPrice: 18, paybackMonths: 2 });
    expect(savingsHeadline(s)).toBe("$10.00/month now → about $1.00/month on your own model.");
    expect(savingsDetail(s)).toBe("You would save about $9.00 a month. Training costs $18.00 once, so it pays for itself in about 2 months.");
  });
  it("takes prices given as strings (they come from Postgres numerics)", () => {
    const s = estimateSavings(traffic, { input: "0.40", output: "1.20" }, "18.00");
    expect(s.kind === "ok" && s.ownMonthly).toBe(1);
  });
  it("says so when there is no traffic", () => {
    for (const t of [null, undefined, { ...traffic, requests: 0 }, { requests: 3, promptTokens: 0, completionTokens: 0, costUsd: 0 }]) {
      const s = estimateSavings(t, { input: 1, output: 1 }, 5);
      expect(s).toEqual({ kind: "none", why: "no-traffic" });
      expect(savingsHeadline(s)).toContain("no recent traffic");
      expect(savingsDetail(s)).toBe("");
    }
  });
  it("says so when a price is missing", () => {
    expect(estimateSavings(traffic, { input: null, output: 1 }, 5)).toEqual({ kind: "none", why: "no-price" });
    expect(estimateSavings(traffic, { input: 1, output: "" }, 5)).toEqual({ kind: "none", why: "no-price" });
  });
  it("does not promise savings when the own model costs the same or more", () => {
    const s = estimateSavings(traffic, { input: 10, output: 10 }, 18);
    expect(s.kind === "ok" && s.cheaper).toBe(false);
    expect(s.kind === "ok" && s.paybackMonths).toBeNull();
    expect(savingsDetail(s)).toContain("would not be cheaper");
  });
  it("leaves payback out when there is no training price yet", () => {
    const s = estimateSavings(traffic, { input: 0.4, output: 1.2 }, null);
    expect(s.kind === "ok" && s.paybackMonths).toBeNull();
    expect(savingsDetail(s)).toBe("You would save about $9.00 a month. The training price comes with our quote.");
  });
  it("says 'less than a month' for a quick payback and handles free traffic", () => {
    expect(savingsDetail(estimateSavings(traffic, { input: 0.4, output: 1.2 }, 0.5))).toContain("in less than a month");
    const free = estimateSavings({ ...traffic, costUsd: 0 }, { input: 0.4, output: 1.2 }, 5);
    expect(free.kind === "ok" && free.cheaper).toBe(false);
  });
});
