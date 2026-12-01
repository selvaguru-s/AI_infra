import { describe, expect, it } from "vitest";
import { countLabels, OPINION_LABEL, splitFinding, findingId, isVerdict, MIN_EACH, REPORTABLE, suggestThreshold, VERDICT_LABEL } from "./security-review";

const m = (verdict: string, score: number) => ({ verdict, score, source: "model" });

describe("review queue helpers", () => {
  it("knows its words and counts", () => {
    expect(isVerdict("confirmed") && isVerdict("false_positive") && isVerdict("false_negative")).toBe(true);
    expect(isVerdict("maybe")).toBe(false);
    expect(VERDICT_LABEL.false_positive).toBe("False alarm");
    expect(countLabels([{ verdict: "confirmed" }, { verdict: "false_positive" }, { verdict: "false_positive" }, { verdict: "false_negative" }])).toEqual({ confirmed: 1, falsePositive: 2, missed: 1 });
    expect(REPORTABLE).toContain("topic");
  });
  it("identifies a finding the way the database does", () => {
    const a = findingId({ requestId: "r", guardrail: "pii", finding: "email", stage: "in" });
    expect(a).toBe(findingId({ requestId: "r", guardrail: "pii", finding: "email", stage: "in" }));
    expect(a).not.toBe(findingId({ requestId: "r", guardrail: "pii", finding: "email", stage: "out" }));
    expect(findingId({ requestId: "a", guardrail: "b c", finding: "d", stage: "in" })).not.toBe(findingId({ requestId: "a b", guardrail: "c", finding: "d", stage: "in" }));
  });
  it("waits for enough labels of each kind", () => {
    const few = suggestThreshold([...Array(MIN_EACH).fill(0).map((_, i) => m("confirmed", 0.9 + i / 100)), ...Array(MIN_EACH - 1).fill(0).map(() => m("false_positive", 0.9))], null);
    expect(few).toEqual({ enough: false, confirmed: MIN_EACH, falsePositive: MIN_EACH - 1, need: MIN_EACH });
    expect(suggestThreshold([], null).enough).toBe(false);
  });
  it("only counts model scores of judged findings", () => {
    const rows = [...Array(10).fill(0).map(() => ({ verdict: "confirmed", score: 1, source: "rules" })), ...Array(10).fill(0).map(() => ({ verdict: "false_positive", score: 1, source: "rules" })), ...Array(10).fill(0).map(() => ({ verdict: "false_negative", score: null, source: "" }))];
    expect(suggestThreshold(rows, null)).toMatchObject({ enough: false, confirmed: 0, falsePositive: 0 });
  });
  it("suggests the highest threshold that keeps 80% of the correct findings, when it removes false alarms", () => {
    const rows = [
      ...[0.95, 0.96, 0.97, 0.98, 0.99, 0.93, 0.94, 0.92, 0.91, 0.90].map((s) => m("confirmed", s)),
      ...[0.89, 0.895, 0.9, 0.91, 0.5, 0.6, 0.7, 0.92].map((s) => m("false_positive", s)),
    ];
    const s = suggestThreshold(rows, 0.89);
    expect(s.enough && s.threshold).toBe(0.92); // 10 correct findings: the 2 lowest (0.90, 0.91) may be lost, so 0.92 keeps 8 of 10
    if (s.enough && s.threshold !== null) {
      expect(s.keepsCorrect).toBe(8);
      expect(s.stopsFalseAlarms).toBe(7);
      expect(s.stopsFalseAlarms).toBe(rows.filter((r) => r.verdict === "false_positive" && r.score! < s.threshold!).length);
      expect(s.text).toBe("A threshold of 0.92 would have stopped 7 of 8 false alarms and kept 8 of 10 correct findings.");
    }
  });
  it("never lowers the threshold and says so when nothing helps", () => {
    const rows = [...Array(6).fill(0).map((_, i) => m("confirmed", 0.9 + i / 100)), ...Array(6).fill(0).map((_, i) => m("false_positive", 0.95 + i / 100))];
    const s = suggestThreshold(rows, 0.89);
    expect(s).toMatchObject({ enough: true, threshold: null });
    const low = suggestThreshold([...Array(6).fill(0).map((_, i) => m("confirmed", 0.9 + i / 100)), ...Array(6).fill(0).map((_, i) => m("false_positive", 0.5 + i / 100))], 0.95);
    expect(low).toMatchObject({ enough: true, threshold: null }); // the current 0.95 is already above every false alarm: nothing to raise
  });
});

describe("second opinions", () => {
  it("splits the stored label", () => {
    expect(splitFinding("injection.user")).toEqual({ base: "injection.user", opinion: null });
    expect(splitFinding("injection.user|llm_yes")).toEqual({ base: "injection.user", opinion: "yes" });
    expect(splitFinding("threat|llm_no")).toEqual({ base: "threat", opinion: "no" });
    expect(splitFinding("x|llm_maybe")).toEqual({ base: "x", opinion: null });
    expect(OPINION_LABEL.yes).toMatch(/real finding/);
  });
});
