import { describe, expect, it } from "vitest";
import { estimateKey, estimateMovedTooFar, estimateSentence, estimateUsd, hasWeakCriteria, relabelProblem, suggestedCap, usd, type RelabelEstimate } from "./relabel";

const est = (o: Partial<RelabelEstimate> = {}): RelabelEstimate => ({ key: "k", teacher: "teacher-big", weak: 40, promptTokens: 20_000, answerTokens: 8_000, usd: 0.25, capped: false, ...o });
const form = { relabelOn: true, relabelTeacher: "teacher-big", relabelCap: "1", dropThumbsDown: true, minScore: "" };

describe("estimateUsd", () => {
  it("is tokens x price per million, rounded up to a hundredth of a cent", () => {
    // 20,000 prompt tokens at $2.00 per 1M = $0.04; 8,000 answer tokens at $10.00 per 1M = $0.08
    expect(estimateUsd({ weak: 40, promptTokens: 20_000, answerTokens: 8_000 }, { inputPer1m: 2, outputPer1m: 10 })).toBeCloseTo(0.12, 10);
    expect(estimateUsd({ weak: 1, promptTokens: 1, answerTokens: 1 }, { inputPer1m: 2, outputPer1m: 10 })).toBe(0.0001);  // never rounds down to nothing
  });
  it("is zero for nothing weak or a free model", () => {
    expect(estimateUsd({ weak: 0, promptTokens: 0, answerTokens: 0 }, { inputPer1m: 2, outputPer1m: 10 })).toBe(0);
    expect(estimateUsd({ weak: 5, promptTokens: 5000, answerTokens: 2000 }, { inputPer1m: 0, outputPer1m: 0 })).toBe(0);
  });
});

describe("suggestedCap", () => {
  it("is half as much again, at least 50 cents, in whole cents", () => {
    expect(suggestedCap(0.12)).toBe(0.5);
    expect(suggestedCap(2)).toBe(3);
    expect(suggestedCap(1.234)).toBe(1.86);
    expect(suggestedCap(0)).toBe(0.5);
  });
});

describe("words", () => {
  it("formats money", () => { expect(usd(0.0123)).toBe("$0.012"); expect(usd(0.5)).toBe("$0.50"); expect(usd(12)).toBe("$12.00"); });
  it("says the estimate and what the cap does", () => {
    expect(estimateSentence(est({ usd: 0.25 }), 1)).toBe("Up to 40 weak answers would be rewritten with teacher-big, for about $0.25 (at most; duplicates are removed first). The job stops by itself at your cap of $1.00.");
    expect(estimateSentence(est({ usd: 0.25 }), 0.1)).toContain("Your cap of $0.10 is below that");
    expect(estimateSentence(est({ weak: 1, usd: 0.01 }), null)).toBe("Up to 1 weak answer would be rewritten with teacher-big, for about $0.010 (at most; duplicates are removed first).");
    expect(estimateSentence(est({ weak: 0, usd: 0 }), 1)).toContain("nothing would be charged");
    expect(estimateSentence(est({ capped: true }), null)).toContain("newest examples that fit under your example limit");
  });
});

describe("relabelProblem", () => {
  const key = "k";
  it("nothing to check when rewriting is off", () => { expect(relabelProblem({ ...form, relabelOn: false, relabelTeacher: "", relabelCap: "" }, null, key)).toBeNull(); });
  it("a good form with a fresh estimate passes", () => { expect(relabelProblem(form, est(), key)).toBeNull(); });
  it("needs weak criteria, a teacher, a sane cap and a fresh estimate", () => {
    expect(relabelProblem({ ...form, dropThumbsDown: false }, est(), key)).toMatch(/which answers are weak/);
    expect(relabelProblem({ ...form, dropThumbsDown: false, minScore: "0.6" }, est(), key)).toBeNull();
    expect(relabelProblem({ ...form, dropThumbsDown: false }, est(), key, 0.7)).toBeNull();  // the page's own score filter counts too
    expect(relabelProblem({ ...form, relabelTeacher: "" }, est(), key)).toMatch(/Choose the teacher/);
    for (const cap of ["", "0", "-1", "x", "1001"]) expect(relabelProblem({ ...form, relabelCap: cap }, est(), key), cap).toMatch(/most you will spend/);
    expect(relabelProblem(form, null, key)).toMatch(/Estimate the cost first/);
    expect(relabelProblem(form, est({ key: "old" }), key)).toMatch(/Estimate the cost first/);
    expect(relabelProblem(form, est({ weak: 0 }), key)).toMatch(/nothing to rewrite/);
  });
});

describe("estimateKey and the confirmed estimate", () => {
  it("changes when any setting that changes the estimate changes", () => {
    const base = { teacher: "a", minScore: "0.6", dropThumbsDown: true, maxItems: "100", filters: "30d" };
    const k = estimateKey(base);
    expect(estimateKey({ ...base, minScore: " 0.6 " })).toBe(k);
    for (const change of [{ teacher: "b" }, { minScore: "0.7" }, { dropThumbsDown: false }, { maxItems: "200" }, { filters: "7d" }]) expect(estimateKey({ ...base, ...change })).not.toBe(k);
  });
  it("weak criteria", () => {
    expect(hasWeakCriteria({ dropThumbsDown: false, minScore: "" })).toBe(false);
    expect(hasWeakCriteria({ dropThumbsDown: true, minScore: "" })).toBe(true);
    expect(hasWeakCriteria({ dropThumbsDown: false, minScore: "0.5" })).toBe(true);
  });
  it("a new estimate may be a little higher than the confirmed one, not much", () => {
    expect(estimateMovedTooFar(1, 1.2)).toBe(false);
    expect(estimateMovedTooFar(1, 1.26)).toBe(true);
    expect(estimateMovedTooFar(0, 0.05)).toBe(false);
    expect(estimateMovedTooFar(0, 0.06)).toBe(true);
  });
});
