// Phase 4 G16: the review queue, as pure functions (no server or browser APIs): the words for verdicts, the key of a finding, and a SUGGESTED threshold
// worked out from the labels. Labels hold kinds, stages, scores and who judged, never request text.

export type Verdict = "confirmed" | "false_positive" | "false_negative";
export const VERDICT_LABEL: Record<Verdict, string> = { confirmed: "Correct", false_positive: "False alarm", false_negative: "Missed" };
export const isVerdict = (v: unknown): v is Verdict => v === "confirmed" || v === "false_positive" || v === "false_negative";

/** A finding is identified the way the database keeps one label per finding. */
export type FindingKey = { requestId: string; guardrail: string; finding: string; stage: string };
export const findingId = (k: FindingKey) => [k.requestId, k.guardrail, k.finding, k.stage].join("\u0001");

export type LabelRow = { id: string; request_id: string; guardrail: string; finding: string; source: string; stage: string; action: string; score: number | null; verdict: string; note: string; created_at: string };

/** Every guardrail a miss can be reported for (the catalog ids, plus the two the owner configures). */
export const REPORTABLE = ["secrets", "pii", "injection", "harm", "tool_abuse", "prompt_leak", "exfiltration", "topic", "schema"] as const;

export type Counts = { confirmed: number; falsePositive: number; missed: number };
export function countLabels(rows: { verdict: string }[]): Counts {
  return { confirmed: rows.filter((r) => r.verdict === "confirmed").length, falsePositive: rows.filter((r) => r.verdict === "false_positive").length, missed: rows.filter((r) => r.verdict === "false_negative").length };
}

// ---- the suggested threshold
export const MIN_EACH = 5; // labels of each kind (correct and false alarm) before a suggestion is made
export const MAY_LOSE_PCT = 20; // the suggestion may lose at most this share of the findings marked correct (keeps at least 80%)

export type Suggestion =
  | { enough: false; confirmed: number; falsePositive: number; need: number }
  | { enough: true; confirmed: number; falsePositive: number; threshold: number | null; stopsFalseAlarms: number; keepsCorrect: number; text: string };

/**
 * From the model scores of findings marked correct and findings marked false alarm, a score above which the guardrail would act, if one separates them.
 * It never lowers anything: only findings that scored high enough to be recorded are labelled, so a lower threshold cannot be judged from them.
 * Rule: the highest threshold that still keeps at least 80% of the findings marked correct; it is suggested only if it also removes false alarms.
 * Only findings with a model score count (rules score 1 and say nothing about a threshold).
 */
export function suggestThreshold(rows: { verdict: string; score: number | null; source: string }[], current: number | null): Suggestion {
  const scored = rows.filter((r) => r.source === "model" && r.score !== null && (r.verdict === "confirmed" || r.verdict === "false_positive"));
  const tp = scored.filter((r) => r.verdict === "confirmed").map((r) => r.score as number).sort((a, b) => a - b);
  const fp = scored.filter((r) => r.verdict === "false_positive").map((r) => r.score as number).sort((a, b) => a - b);
  if (tp.length < MIN_EACH || fp.length < MIN_EACH) return { enough: false, confirmed: tp.length, falsePositive: fp.length, need: MIN_EACH };
  const keepIdx = Math.floor((tp.length * MAY_LOSE_PCT) / 100); // allowed to lose this many of the lowest correct findings (integer arithmetic: 1 - 0.8 is not exactly 0.2)
  let t = Math.floor(tp[keepIdx] * 100 + 1e-6) / 100; // the highest threshold that keeps >= 80% of the correct ones (+ 1e-6: a score stored as a 32-bit float, 0.93 coming back as 0.9299999, must not round down)
  const base = current ?? 0;
  if (t <= base) t = base;
  const stops = fp.filter((s) => s < t).length;
  const keeps = tp.filter((s) => s >= t).length;
  if (stops === 0 || t <= base) {
    return { enough: true, confirmed: tp.length, falsePositive: fp.length, threshold: null, stopsFalseAlarms: 0, keepsCorrect: tp.length,
      text: "No higher threshold would remove false alarms without also losing correct findings. Keep the current setting." };
  }
  return { enough: true, confirmed: tp.length, falsePositive: fp.length, threshold: t, stopsFalseAlarms: stops, keepsCorrect: keeps,
    text: `A threshold of ${t.toFixed(2)} would have stopped ${stops} of ${fp.length} false alarms and kept ${keeps} of ${tp.length} correct findings.` };
}

// ---- G18: the second opinion rows
/** A second opinion is stored as the finding's own label plus "|llm_yes" or "|llm_no". */
export function splitFinding(label: string): { base: string; opinion: "yes" | "no" | null } {
  const i = label.indexOf("|llm_");
  if (i < 0) return { base: label, opinion: null };
  const o = label.slice(i + 5);
  return { base: label.slice(0, i), opinion: o === "yes" ? "yes" : o === "no" ? "no" : null };
}
export const OPINION_LABEL = { yes: "Second opinion: looks like a real finding", no: "Second opinion: probably fine" } as const;
