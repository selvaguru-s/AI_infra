import { describe, expect, it } from "vitest";
import { parseCascade, summarizeCascade, type CascadeRow } from "./cascade-math";
import { cascadeFromJson, cascadeToJson, describeCascade, emptyCascade, validateCascade } from "./agent-cascade";

const rec = (escalated: boolean, steps: object[]) => JSON.stringify({ cheap: "gpt-5-nano", strong: "gpt-5", escalated, steps });
const row = (record: string, id = "r"): CascadeRow => ({ requestId: id, at: "", agent: "a", status: 200, costUsd: 0, record: parseCascade(record) });

describe("parseCascade", () => {
  it("reads a record and survives damage", () => {
    const r = parseCascade(rec(true, [{ model: "gpt-5-nano", role: "cheap", outcome: "rejected", check: "empty", reason: "x", cost_usd: 0.00001, tokens: 15, latency_ms: 5 }]));
    expect(r?.escalated).toBe(true);
    expect(r?.steps[0]).toMatchObject({ role: "cheap", check: "empty", costUsd: 0.00001, tokens: 15 });
    for (const bad of ["", "nope", "[]", "{}", '{"cheap":"","steps":[]}', '{"cheap":"a"}', null, 5]) expect(parseCascade(bad)).toBeNull();
    expect(parseCascade('{"cheap":"a","steps":[1,{"x":1},{"model":"m"}]}')?.steps).toHaveLength(1);
  });
});

describe("summarizeCascade", () => {
  it("counts accepted, escalated, rejection reasons and the money spent on thrown-away answers", () => {
    const rows = [
      row(rec(false, [{ model: "n", role: "cheap", outcome: "accepted", cost_usd: 1e-5 }])),
      row(rec(false, [{ model: "n", role: "cheap", outcome: "accepted", cost_usd: 1e-5 }])),
      row(rec(true, [{ model: "n", role: "cheap", outcome: "rejected", check: "refusal", cost_usd: 2e-5 }, { model: "s", role: "strong", outcome: "ok", cost_usd: 7e-5 }])),
      row(rec(true, [{ model: "n", role: "cheap", outcome: "rejected", check: "refusal", cost_usd: 3e-5 }, { model: "s", role: "strong", outcome: "ok", cost_usd: 7e-5 }])),
      row(rec(true, [{ model: "n", role: "cheap", outcome: "error", cost_usd: 0 }, { model: "s", role: "strong", outcome: "ok", cost_usd: 7e-5 }])),
      row("garbage"),
    ];
    const s = summarizeCascade(rows);
    expect(s).toMatchObject({ requests: 5, accepted: 2, escalated: 3 });
    expect(s.wastedUsd).toBeCloseTo(5e-5, 12);
    expect(s.byCheck).toEqual([{ check: "refusal", requests: 2 }, { check: "error", requests: 1 }]);
  });
  it("is empty without rows", () => {
    expect(summarizeCascade([])).toEqual({ requests: 0, accepted: 0, escalated: 0, wastedUsd: 0, byCheck: [] });
  });
});

describe("agent cascade form", () => {
  it("reads and writes the stored shape", () => {
    expect(cascadeFromJson({})).toEqual(emptyCascade());
    expect(cascadeFromJson(null).enabled).toBe(false);
    expect(cascadeFromJson({ model: "BAD NAME" }).enabled).toBe(false);
    expect(cascadeFromJson({ model: "gpt-5-nano" })).toEqual({ enabled: true, model: "gpt-5-nano", checks: ["empty", "refusal", "json"] });
    expect(cascadeFromJson({ model: "m", checks: ["json", "bogus", "json"] })).toEqual({ enabled: true, model: "m", checks: ["json"] });
    expect(cascadeToJson({ enabled: false, model: "m", checks: ["json"] })).toEqual({});
    expect(cascadeToJson({ enabled: true, model: "m", checks: ["empty", "refusal", "json"] })).toEqual({ model: "m" });
    expect(cascadeToJson({ enabled: true, model: "m", checks: ["refusal"] })).toEqual({ model: "m", checks: ["refusal"] });
  });
  it("validates", () => {
    const on = { enabled: true, model: "gpt-5-nano", checks: ["empty"] as const };
    expect(validateCascade({ ...on, checks: [...on.checks] }, "gpt-5")).toBeNull();
    expect(validateCascade({ ...on, checks: [...on.checks] }, "gpt-5-nano")).toMatch(/different model/);
    expect(validateCascade({ ...on, checks: [] }, null)).toMatch(/at least one check/);
    expect(validateCascade({ ...on, model: "", checks: ["empty"] }, null)).toMatch(/choose the model/);
    expect(validateCascade({ enabled: false, model: "", checks: [] }, null)).toBeNull();
  });
  it("describes in plain words", () => {
    expect(describeCascade(emptyCascade())).toBe("");
    expect(describeCascade({ enabled: true, model: "n", checks: ["empty", "refusal", "json"] })).toBe("n first, then the normal model if the answer is empty, refused or not valid JSON");
    expect(describeCascade({ enabled: true, model: "n", checks: ["refusal"] })).toBe("n first, then the normal model if the answer is refused");
  });
});
