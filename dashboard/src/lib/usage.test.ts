import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/clickhouse", () => ({ chQuery: vi.fn() }));

import { parseUsageFilters, projectMonthEnd, windowFor } from "./usage";

describe("projectMonthEnd", () => {
  it("scales month-to-date spend to the whole month", () => {
    const r = projectMonthEnd(10, new Date("2026-11-15T00:00:00Z")); // 14 of 30 days elapsed
    expect(r.projected).toBeCloseTo((10 * 30) / 14, 6);
    expect(r.low).toBe(false);
    expect(r.elapsedDays).toBeCloseTo(14, 6);
  });
  it("flags the first days of a month as low confidence", () => {
    expect(projectMonthEnd(1, new Date("2026-11-02T12:00:00Z")).low).toBe(true);
  });
  it("never divides by zero at the very start of the month", () => {
    expect(Number.isFinite(projectMonthEnd(0, new Date("2026-11-01T00:00:00Z")).projected)).toBe(true);
  });
  it("handles February and December rollover", () => {
    expect(projectMonthEnd(28, new Date("2027-02-15T00:00:00Z")).projected).toBeCloseTo((28 * 28) / 14, 6);
    expect(projectMonthEnd(31, new Date("2026-12-16T00:00:00Z")).projected).toBeCloseTo((31 * 31) / 15, 6);
  });
});

describe("windowFor", () => {
  const now = new Date("2026-11-14T10:20:00Z");
  it("7d and 30d end after the current hour and start whole hours back", () => {
    const w = windowFor("7d", now);
    expect(w.to.toISOString()).toBe("2026-11-14T11:00:00.000Z");
    expect(w.from.toISOString()).toBe("2026-11-07T11:00:00.000Z");
    expect(windowFor("30d", now).from.toISOString()).toBe("2026-10-15T11:00:00.000Z");
  });
  it("mtd starts at the first of the UTC month", () => {
    expect(windowFor("mtd", now).from.toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });
});

describe("parseUsageFilters", () => {
  it("defaults and validates", () => {
    expect(parseUsageFilters({})).toEqual({ range: "30d", scope: "project", tagKey: "customer" });
    expect(parseUsageFilters({ range: "mtd", scope: "org", tag: "feature" })).toEqual({ range: "mtd", scope: "org", tagKey: "feature" });
    expect(parseUsageFilters({ range: "evil", tag: "x'; DROP" }).tagKey).toBe("customer");
  });
});
