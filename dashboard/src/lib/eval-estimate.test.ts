import { describe, expect, it } from "vitest";
import { estimateEval, usdText, JUDGE_OUTPUT_TOKENS, type DatasetStats } from "./eval-estimate";
import { BUILTIN_RUBRICS, resolveRubric } from "./eval-rubrics";

// 10 items, each question 400 chars (100 tokens) in 2 messages, each logged answer 800 chars (200 tokens)
const stats: DatasetStats = { items: 10, inputChars: 4000, answerChars: 8000, answers: 10, expectedChars: 0, messages: 20 };
const cheap = { model: "gpt-5-mini", inputPrice: 0.25, outputPrice: 2 };    // USD per 1M tokens
const big = { model: "gpt-5", inputPrice: 1.25, outputPrice: 10 };

describe("estimateEval", () => {
  it("prices candidate calls from tokens x tenant prices", () => {
    const e = estimateEval({ stats, candidates: [cheap, big], judge: cheap, rubricChars: 400, compareOriginal: false });
    const inTok = 1000 + 20 * 4;       // question tokens for all items
    const outTok = 2000;                // 10 answers x 200 tokens
    expect(e.candidates[0]).toMatchObject({ model: "gpt-5-mini", calls: 10, inputTokens: inTok, outputTokens: outTok });
    expect(e.candidates[0].usd).toBeCloseTo((inTok * 0.25 + outTok * 2) / 1e6, 10);
    expect(e.candidates[1].usd).toBeCloseTo((inTok * 1.25 + outTok * 10) / 1e6, 10);
  });
  it("judge reads question, answer, rubric and overhead for every item x candidate", () => {
    const e = estimateEval({ stats, candidates: [cheap, big], judge: cheap, rubricChars: 400, compareOriginal: false });
    expect(e.judge.calls).toBe(20);
    expect(e.judge.outputTokens).toBe(20 * JUDGE_OUTPUT_TOKENS);
    // per candidate: question tokens (1080) + 10 items x answer (200); plus per call: rubric 100 + overhead 200
    expect(e.judge.inputTokens).toBe(2 * (1080 + 10 * 200) + 20 * (100 + 200));
    expect(e.judge.usd).toBeCloseTo((e.judge.inputTokens * 0.25 + e.judge.outputTokens * 2) / 1e6, 10);
    expect(e.calls).toBe(10 * 2 + 20);
  });
  it("comparing with the original answer adds it to the judge's reading", () => {
    const a = estimateEval({ stats, candidates: [cheap], judge: cheap, rubricChars: 0, compareOriginal: false });
    const b = estimateEval({ stats, candidates: [cheap], judge: cheap, rubricChars: 0, compareOriginal: true });
    expect(b.judge.inputTokens - a.judge.inputTokens).toBe(10 * 200);
  });
  it("total is the sum, with a range around it", () => {
    const e = estimateEval({ stats, candidates: [cheap, big], judge: cheap, rubricChars: 400, compareOriginal: true });
    expect(e.totalUsd).toBeCloseTo(e.candidates[0].usd + e.candidates[1].usd + e.judge.usd, 12);
    expect(e.lowUsd).toBeLessThan(e.totalUsd);
    expect(e.highUsd).toBeGreaterThan(e.totalUsd);
  });
  it("falls back to a default answer length when no item has an answer, and handles an empty dataset", () => {
    const none = estimateEval({ stats: { ...stats, answerChars: 0, answers: 0 }, candidates: [cheap], judge: cheap, rubricChars: 0, compareOriginal: true });
    expect(none.candidates[0].outputTokens).toBe(10 * 200);
    const empty = estimateEval({ stats: { items: 0, inputChars: 0, answerChars: 0, answers: 0, expectedChars: 0, messages: 0 }, candidates: [cheap], judge: cheap, rubricChars: 0, compareOriginal: true });
    expect(empty.totalUsd).toBe(0);
  });
  it("formats money", () => {
    expect(usdText(0)).toBe("$0");
    expect(usdText(0.00123)).toBe("$0.0012");
    expect(usdText(12.345)).toBe("$12.35");
  });
});

describe("rubrics", () => {
  it("built-ins resolve to their text; custom needs real text", () => {
    expect(resolveRubric("correctness", undefined)).toEqual({ ok: true, kind: "correctness", text: BUILTIN_RUBRICS.correctness.instructions });
    expect(resolveRubric("custom", "   short ").ok).toBe(false);
    expect(resolveRubric("custom", "Judge whether the answer is polite.")).toMatchObject({ ok: true, kind: "custom" });
    expect(resolveRubric("custom", "x".repeat(4001)).ok).toBe(false);
    expect(resolveRubric("vibes", "anything long enough").ok).toBe(false);
  });
});
