// Module 3.14b-2: "Try on 10% of traffic". A trial sends a share of one model name's requests to a candidate model (a split rule, 3.14b-1) and has
// two quality monitors judge the candidate's answers and the current model's answers. After about a week the owner compares the two averages and
// presses Apply (the rule becomes a normal one) or Discard. Pure helpers, so the verdict can be tested with worked numbers.
import { MIN_SAMPLES, QUALITY_TOLERANCE } from "@/lib/advisor-math";
import type { MonitorInput } from "@/lib/quality-math";

export const TRIAL_SPLIT_PCT = 10;
export const TRIAL_MIN_DAYS = 7;
export const CANARY_SAMPLE_PCT = "50"; // share of the canary's requests that are judged (it only receives 10% of the traffic)
export const BASELINE_SAMPLE_PCT = "5"; // share of the current model's requests that are judged (it receives the other 90%)

export type Side = { n: number; avg: number | null };
export type TrialRow = {
  id: string; ruleId: string | null; requested: string; currentModel: string; candidate: string; splitPct: number;
  canaryMonitorId: string | null; baselineMonitorId: string | null; status: "running" | "applied" | "discarded"; startedAt: string; endedAt: string | null;
};
export type Verdict = { state: "collecting" | "good" | "worse"; delta: number | null; text: string };

export function daysRunning(t: Pick<TrialRow, "startedAt" | "endedAt">, now: Date): number {
  const end = t.endedAt ? new Date(t.endedAt) : now;
  return Math.max(0, Math.floor((end.getTime() - new Date(t.startedAt).getTime()) / 86_400_000));
}

/**
 * Is the candidate good enough? Only an opinion: it needs a week and at least MIN_SAMPLES judged answers on each side, and then compares the averages with
 * the same tolerance the Recommendations rules use (the candidate may be up to 0.02 lower). Nothing is applied by it.
 */
export function trialVerdict(canary: Side, baseline: Side, days: number): Verdict {
  const missing: string[] = [];
  if (days < TRIAL_MIN_DAYS) missing.push(`${TRIAL_MIN_DAYS - days} more day${TRIAL_MIN_DAYS - days === 1 ? "" : "s"}`);
  if (canary.n < MIN_SAMPLES) missing.push(`${MIN_SAMPLES - canary.n} more judged answers from the new model`);
  if (baseline.n < MIN_SAMPLES) missing.push(`${MIN_SAMPLES - baseline.n} more judged answers from the current model`);
  if (missing.length || canary.avg === null || baseline.avg === null) {
    return { state: "collecting", delta: canary.avg !== null && baseline.avg !== null ? canary.avg - baseline.avg : null, text: `Still collecting: ${missing.join(", ") || "scores"}.` };
  }
  const delta = canary.avg - baseline.avg;
  if (delta >= -QUALITY_TOLERANCE - 1e-9) return { state: "good", delta, text: `The new model scored ${canary.avg.toFixed(2)} against ${baseline.avg.toFixed(2)}: ${delta >= 0 ? "as good or better" : `${(-delta).toFixed(2)} lower, within the ${QUALITY_TOLERANCE} you accept`}.` };
  return { state: "worse", delta, text: `The new model scored ${canary.avg.toFixed(2)} against ${baseline.avg.toFixed(2)}: ${(-delta).toFixed(2)} lower, more than the ${QUALITY_TOLERANCE} you accept.` };
}

/** The two monitors a trial creates. The canary's traffic is tagged by the gateway (canary_rule = the first 8 characters of the rule's id). */
export function trialMonitors(ruleId: string, currentModel: string, candidate: string): { canary: MonitorInput; baseline: MonitorInput } {
  const common = { enabled: true, agent: "", rubricKind: "correctness", rubricText: "", judgeModel: "gpt-5-mini", dailyBudgetUsd: "1" };
  return {
    canary: { ...common, name: `Trial: ${candidate}`.slice(0, 80), ratePct: CANARY_SAMPLE_PCT, model: "", tag: `canary_rule=${ruleId.slice(0, 8)}` },
    baseline: { ...common, name: `Trial baseline: ${currentModel}`.slice(0, 80), ratePct: BASELINE_SAMPLE_PCT, model: currentModel, tag: "" },
  };
}
