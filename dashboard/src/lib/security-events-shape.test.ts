import { describe, expect, it } from "vitest";
import { coverageSentence, DAYS_LABEL, headline, parseEventFilters, shapeCompare, shapeCoverage, shapeDays, shapeKeys, shapeTotals, shapeTypes, shapeUsers, typeLabel } from "./security-events-shape";

describe("security events shaping", () => {
  it("reads the filters, falling back to the safe defaults", () => {
    expect(parseEventFilters({})).toEqual({ days: 7, scope: "org" });
    expect(parseEventFilters({ days: "30", scope: "project" })).toEqual({ days: 30, scope: "project" });
    expect(parseEventFilters({ days: "999", scope: "x" })).toEqual({ days: 7, scope: "org" });
    expect(parseEventFilters({ days: ["1"], scope: ["project"] })).toEqual({ days: 1, scope: "project" });
  });
  it("totals by outcome and ignores what it does not know", () => {
    const t = shapeTotals([{ action: "block", findings: 5, requests: 3 }, { action: "flag", findings: 9, requests: 9 }, { action: "unknown", findings: 1, requests: 1 }, { action: "block", findings: 1, requests: 1 }]);
    expect(t.block).toEqual({ findings: 6, requests: 4 });
    expect(t.flag.requests).toBe(9);
    expect(t.mask.requests + t.skipped.requests).toBe(0);
  });
  it("one row per type with request counts, busiest first, plain names", () => {
    const rows = shapeTypes([
      { guardrail: "pii", action: "flag", findings: 10, requests: 8 }, { guardrail: "pii", action: "mask", findings: 3, requests: 3 },
      { guardrail: "secrets", action: "block", findings: 11, requests: 11 }, { guardrail: "topic", action: "flag", findings: 1, requests: 1 }, { guardrail: "custom_x", action: "flag", findings: 1, requests: 1 },
      { guardrail: "pii", action: "weird", findings: 1, requests: 1 },
    ]);
    expect(rows.map((r) => [r.guardrail, r.label, r.total])).toEqual([["secrets", "Secrets", 11], ["pii", "Personal data", 11], ["custom_x", "custom_x", 1], ["topic", "Your topic rules", 1]]);
    expect(rows[1].counts).toEqual({ block: 0, mask: 3, flag: 8, skipped: 0 });
    expect(typeLabel("exfiltration")).toBe("Data leaving through links");
  });
  it("gives every day of the range, quiet ones too, oldest first", () => {
    const d = shapeDays([{ day: "2026-12-01", action: "block", requests: 2 }, { day: "2026-11-29", action: "flag", requests: 5 }, { day: "2026-10-01", action: "flag", requests: 99 }, { day: "2026-12-01", action: "nope", requests: 1 }], 7, "2026-12-01");
    expect(d).toHaveLength(7);
    expect(d[0].day).toBe("2026-11-25");
    expect(d[6]).toEqual({ day: "2026-12-01", block: 2, mask: 0, flag: 0, skipped: 0 });
    expect(d.find((p) => p.day === "2026-11-29")?.flag).toBe(5);
    expect(shapeDays([], 1, "2026-12-01").map((p) => p.day)).toEqual(["2026-11-30", "2026-12-01"]);
  });
  it("keys and users, busiest first, a deleted key and a missing user said plainly", () => {
    expect(shapeKeys([{ key_id: "a", key_prefix: "gw_live_ab", findings: 2, blocked: 0 }, { key_id: "b", key_prefix: null, findings: 7, blocked: 3 }]).map((k) => [k.label, k.findings])).toEqual([["A key that was deleted", 7], ["gw_live_ab…", 2]]);
    expect(shapeUsers([{ user: "", findings: 9, blocked: 0 }, { user: "ana", findings: 2, blocked: 1 }, { user: "bo", findings: 4, blocked: 0 }]).map((u) => u.user)).toEqual(["bo", "ana"]);
  });
  it("compares our checks with Azure's filter", () => {
    expect(shapeCompare({ total: 100, ours_block: 4, ours_watch: 6, azure_input: 2, azure_output: 1, both: 2 })).toEqual({
      total: 100, oursRefused: 4, oursWatched: 6, azureInput: 2, azureOutput: 1, azureAny: 3, both: 2, onlyOurs: 8, onlyAzure: 1 });
    expect(shapeCompare(undefined).total).toBe(0);
  });
  it("says what the numbers are", () => {
    const t = shapeTotals([{ action: "block", findings: 2, requests: 2 }, { action: "flag", findings: 5, requests: 4 }]);
    expect(headline(t, 7)).toBe("Last 7 days: 2 refused, 0 changed, 4 only watched.");
    expect(headline(shapeTotals([]), 1)).toBe("Nothing was found in the last 24 hours.");
    expect(DAYS_LABEL[30]).toBe("Last 30 days");
  });
  it("works out how many of the requests that needed a model check were really checked", () => {
    expect(shapeCoverage({ needed: 200, unchecked: 50 })).toEqual({ needed: 200, unchecked: 50, checked: 150, checkedPct: 75 });
    expect(shapeCoverage({ needed: 3, unchecked: 1 }).checkedPct).toBe(66.7);
    expect(shapeCoverage({ needed: 5, unchecked: 9 })).toMatchObject({ unchecked: 5, checkedPct: 0 }); // never more unchecked than needed
    expect(shapeCoverage(undefined)).toEqual({ needed: 0, unchecked: 0, checked: 0, checkedPct: null });
    expect(coverageSentence(shapeCoverage({ needed: 1204, unchecked: 36 }))).toBe("The model checks ran for 97% of the 1,204 requests that needed one; 36 could not be checked.");
    expect(coverageSentence(shapeCoverage(undefined))).toMatch(/No request in this time needed a model security check/);
  });
});
