import { describe, expect, it } from "vitest";
import { bestCandidate, csvCell, csvHeader, csvLine, isFinal, msText, progressPct, scoreText, shapeReport, usdText, verdictShares, type ReportRaw } from "./eval-report";

const raw = (o: Partial<ReportRaw>): ReportRaw => ({ model: "a", results: 10, answered: 9, errors: 1, scored: 8, judge_errors: 1, avg_score: "0.45", wins: 3, ties: 2, losses: 3, cost_usd: "0.01", judge_cost_usd: "0.002", prompt_tokens: 100, completion_tokens: 50, latency_p50: 500, latency_p95: 1000, ...o });

describe("shapeReport", () => {
  it("keeps the order the candidates were chosen in and fills missing models with zeros", () => {
    const rows = shapeReport([raw({ model: "b", avg_score: 0.9 }), raw({ model: "a" })], ["a", "b", "c"]);
    expect(rows.map((r) => r.model)).toEqual(["a", "b", "c"]);
    expect(rows[0]).toMatchObject({ results: 10, avgScore: 0.45, costUsd: 0.01, costPerRequest: 0.001, p50: 500, p95: 1000, judgeErrors: 1 });
    expect(rows[2]).toMatchObject({ results: 0, avgScore: null, costPerRequest: null, p50: null });
  });
  it("turns a missing average into null and a missing latency into null", () => {
    const r = shapeReport([raw({ avg_score: null, latency_p50: null, latency_p95: null, results: 0 })], ["a"])[0];
    expect(r.avgScore).toBeNull();
    expect(r.p50).toBeNull();
    expect(r.costPerRequest).toBeNull();
  });
});

describe("bestCandidate", () => {
  const rows = (a: number | null, b: number | null, ac = 0.001, bc = 0.001) => shapeReport([raw({ model: "a", avg_score: a, cost_usd: ac * 10 }), raw({ model: "b", avg_score: b, cost_usd: bc * 10 })], ["a", "b"]);
  it("is the higher average score", () => expect(bestCandidate(rows(0.7, 0.9))).toBe("b"));
  it("goes to the cheaper one on a tie", () => expect(bestCandidate(rows(0.8, 0.8, 0.002, 0.001))).toBe("b"));
  it("needs at least two scored candidates", () => { expect(bestCandidate(rows(0.7, null))).toBeNull(); expect(bestCandidate(rows(null, null))).toBeNull(); });
});

describe("formatting", () => {
  it("formats scores, latency, money and progress", () => {
    expect(scoreText(0.45)).toBe("0.450");
    expect(scoreText(null)).toBe("—");
    expect(msText(12345)).toBe("12,345 ms");
    expect(usdText(0.000123)).toBe("$0.000123");
    expect(usdText(1.23456)).toBe("$1.2346");
    expect(usdText(0)).toBe("$0");
    expect(progressPct(24, 24)).toBe(100);
    expect(progressPct(1, 3)).toBe(33);
    expect(progressPct(0, 0)).toBe(0);
    expect(isFinal("done") && isFinal("failed") && isFinal("cancelled")).toBe(true);
    expect(isFinal("running") || isFinal("queued")).toBe(false);
  });
  it("verdict shares are of the compared answers only", () => {
    expect(verdictShares({ wins: 3, ties: 2, losses: 3 })).toEqual({ total: 8, win: 0.375, tie: 0.25, loss: 0.375 });
    expect(verdictShares({ wins: 0, ties: 0, losses: 0 })).toEqual({ total: 0, win: 0, tie: 0, loss: 0 });
  });
});

describe("CSV", () => {
  it("quotes, escapes and defuses formulas", () => {
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("@x")).toBe("'@x");
    expect(csvCell("-1")).toBe("'-1");
    expect(csvCell(null)).toBe("");
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell(0.5)).toBe("0.5");
  });
  it("writes the header and one line per row in column order", () => {
    expect(csvHeader().split(",")[0]).toBe("item_id");
    const row = Object.fromEntries(csvHeader().split(",").map((c) => [c, c === "answer" ? "=cmd" : c === "score" ? 0.9 : ""])) as never;
    const cells = csvLine(row).split(",");
    expect(cells[3]).toBe("0.9");
    expect(cells[6]).toBe("'=cmd");
  });
});
