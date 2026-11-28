"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Lightbulb } from "lucide-react";
import { applyRecommendation } from "@/app/(app)/advisor-actions";
import { applyTrial, discardTrial, setSuggestionStatus, startTrial } from "@/app/(app)/trial-actions";
import { Dialog } from "@gateway/ui/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { Tone } from "@gateway/ui/components/form";
import { FlashAlert, type Flash } from "@gateway/ui/components/notice";
import { PageHeader } from "@gateway/ui/components/page-header";
import { StatCard } from "@/components/stat-card";
import { Button } from "@gateway/ui/components/ui/button";
import { MIN_SAMPLES, totalSavings, type Card, type Option } from "@/lib/advisor-math";
import { money } from "@/lib/insights-math";
import { useCaseLabel } from "@/lib/usecase";
import { TRIAL_MIN_DAYS, TRIAL_SPLIT_PCT } from "@/lib/trial-math";
import type { SuggestionStatus, TrialView } from "@/lib/trials";
import { UseInCode } from "@/components/use-in-code";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

const pct = (v: number) => `${Math.round(v * 100)}%`;
const q2 = (v: number) => v.toFixed(2);

export function AdvisorView({ project, cards, error, canApply, trials = [], statuses = [], readiness }: {
  readiness?: Step[];
  project: { id: string; name: string } | null; cards: Card[] | null; error: string | null; canApply: boolean; trials?: TrialView[]; statuses?: SuggestionStatus[];
}) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [apply, setApply] = useState<{ card: Card; option: Option } | null>(null);
  const [trial, setTrial] = useState<{ card: Card; option: Option } | null>(null);
  const [ending, setEnding] = useState<{ t: TrialView; how: "apply" | "discard" } | null>(null);
  const statusOf = (c: Card, o: Option) => statuses.find((s) => s.useCase === c.useCase && s.model === c.model && s.optionModel === o.model)?.status;
  const newCount = statuses.filter((s) => s.status === "new").length;
  const running = (requested: string) => trials.find((t) => t.status === "running" && t.requested === requested);
  const run = (fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>, after?: () => void) => start(async () => {
    const r = await fn();
    setFlash(r.ok ? { kind: "success", text: r.message ?? "Done." } : { kind: "danger", text: r.error });
    after?.();
  });
  const savings = cards ? totalSavings(cards) : 0;
  const withOptions = cards?.filter((c) => c.status === "ok").length ?? 0;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Recommendations" description={`Which model to use for each kind of work${project ? ` in ${project.name}` : ""}, from the last 30 days of your own traffic and scores. Nothing changes until you press Apply.`} />
      <FlashAlert flash={flash} />
      <ReadinessCard steps={readiness} page="advisor" />
      <UseInCode kind="feedback" collapsed intro={<>Recommendations need scored answers. Besides quality monitors and evaluations, your users&apos; thumbs up or down count too: send them like this.</>} />
      {newCount > 0 && (
        <div role="status" data-testid="advisor-new" data-count={newCount} className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-secondary p-3 text-sm">
          <span>{newCount === 1 ? "1 new suggestion" : `${newCount} new suggestions`} from the weekly check.</span>
          {canApply && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => setSuggestionStatus(null, "seen"))}>Mark all as seen</Button>}
        </div>
      )}
      {trials.length > 0 && (
        <section aria-labelledby="trials-heading" className="flex flex-col gap-3" data-testid="trials">
          <div>
            <h2 id="trials-heading" className="text-base font-semibold">Trials</h2>
            <p className="text-sm text-muted-foreground">A trial sends {TRIAL_SPLIT_PCT}% of the requests for a model name to the new model and compares its judged quality with the current model's. After {TRIAL_MIN_DAYS} days you decide.</p>
          </div>
          <ul className="flex flex-col gap-3">
            {trials.map((t) => (
              <li key={t.id} data-testid="trial" data-requested={t.requested} data-candidate={t.candidate} data-status={t.status} data-state={t.verdict.state} data-days={t.days}
                data-canary-n={t.canary.n} data-baseline-n={t.baseline.n} className="flex flex-col gap-2 rounded-xl border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm"><span className="font-mono font-medium">{t.requested}</span> → <span className="font-mono font-medium">{t.candidate}</span> on {t.splitPct}% of requests
                    <span className="text-muted-foreground"> · {t.status === "running" ? `day ${t.days}` : `${t.days} days`}</span></p>
                  <Tone tone={t.status === "running" ? "neutral" : t.status === "applied" ? "good" : "warn"}>{t.status === "running" ? "Running" : t.status === "applied" ? "Applied" : "Discarded"}</Tone>
                </div>
                <p className="text-sm text-muted-foreground" data-testid="trial-scores">
                  New model {t.canary.avg !== null ? q2(t.canary.avg) : "no score yet"} ({t.canary.n} judged) · {t.currentModel} {t.baseline.avg !== null ? q2(t.baseline.avg) : "no score yet"} ({t.baseline.n} judged)
                </p>
                {t.status === "running" && (
                  <>
                    <p className="text-sm" data-testid="trial-verdict" data-state={t.verdict.state}>{t.verdict.text}</p>
                    {canApply && (
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" onClick={() => setEnding({ t, how: "apply" })}>Apply to all requests</Button>
                        <Button size="sm" variant="outline" onClick={() => setEnding({ t, how: "discard" })}>Discard</Button>
                      </div>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && <p role="alert" className="rounded-lg border border-destructive/40 p-3 text-sm text-destructive">{error}</p>}
      {!project && <div className="rounded-xl border"><EmptyState icon={Lightbulb} title="Select a project" hint="Recommendations are made per project. Choose one in the sidebar." /></div>}
      {project && cards && cards.length === 0 && <div className="rounded-xl border"><EmptyState icon={Lightbulb} title="Not enough traffic yet" hint="A use case needs at least 20 successful requests in 30 days to get a recommendation." /></div>}
      {cards && cards.length > 0 && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <StatCard label="Possible savings per month" value={<span data-testid="advisor-total" data-value={savings}>{money(savings)}</span>} />
            <StatCard label="Use cases with a suggestion" value={<span data-testid="advisor-count">{withOptions}</span>} />
          </div>
          <ul className="flex flex-col gap-4">
            {cards.map((c) => (
              <li key={`${c.useCase}|${c.model}`} data-testid="advisor-card" data-usecase={c.useCase} data-model={c.model} data-status={c.status} data-requests={c.requests} data-cost={c.costUsd} className="flex flex-col gap-3 rounded-xl border bg-card p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold">{useCaseLabel(c.useCase)}</h2>
                    <p className="text-sm text-muted-foreground">
                      Now <span className="font-mono text-foreground">{c.model}</span> · {c.requests.toLocaleString()} requests · {money(c.costUsd)} in 30 days
                      {c.quality !== null && c.status !== "unscored" && <> · quality <span data-testid="advisor-quality">{q2(c.quality)}</span>{c.samples > 0 && ` (${c.samples} scored)`}</>}
                    </p>
                  </div>
                  {c.status === "ok" && <Tone tone="good">{c.options.length === 1 ? "1 option" : `${c.options.length} options`}</Tone>}
                </div>
                {c.status === "insufficient" && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-secondary p-3 text-sm">
                    <span>Not enough data: {c.samples} of {MIN_SAMPLES} scored samples. Run an evaluation to find out whether a cheaper model would do.</span>
                    <Button asChild variant="outline" size="sm"><Link href={`/evals/new?candidates=${encodeURIComponent(c.model)}`}>Run an eval</Link></Button>
                  </div>
                )}
                {c.status === "unscored" && <p className="rounded-lg bg-secondary p-3 text-sm">We have no quality score for this model yet, so we cannot compare it. Run an evaluation.</p>}
                {c.status === "no-options" && <p className="text-sm text-muted-foreground">No other model is clearly better or at least 30% cheaper at the same quality. Keep this one.</p>}
                {c.options.map((o) => (
                  <div key={o.model} data-testid="advisor-option" data-model={o.model} data-kind={o.kind} data-savings-pct={o.savingsPct} data-savings-usd={o.savingsUsd} data-quality={o.quality} className="flex flex-col gap-2 rounded-lg border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm">
                        <span className="font-mono font-medium">{o.model}</span>{" "}
                        {statusOf(c, o) === "new" && <span data-testid="advisor-option-new"><Tone tone="good">New this week</Tone>{" "}</span>}
                        <span className="text-muted-foreground">quality {q2(o.quality)} vs {q2(c.quality ?? 0)}{o.measured ? "" : " (our estimate)"}</span>
                      </p>
                      <p className="font-mono text-sm font-semibold">
                        {o.kind === "cheaper" ? `save about ${pct(o.savingsPct)} · ${money(o.savingsUsd)} / month` : `+${q2(o.qualityDelta)} quality · ${o.savingsUsd >= 0 ? "same cost" : `${money(-o.savingsUsd)} more / month`}`}
                      </p>
                    </div>
                    {!o.measured && <p className="text-xs text-muted-foreground">Based on our baseline, not on your data yet. Confirm with an eval before you switch.</p>}
                    <div className="flex flex-wrap gap-2">
                      <Button asChild variant="outline" size="sm"><Link href={`/evals/new?candidates=${encodeURIComponent(c.model)},${encodeURIComponent(o.model)}`}>Confirm with an eval</Link></Button>
                      {canApply && <Button size="sm" onClick={() => setApply({ card: c, option: o })}>Apply</Button>}
                      {canApply && !running(c.requested) && <Button size="sm" variant="outline" onClick={() => setTrial({ card: c, option: o })}>Try on {TRIAL_SPLIT_PCT}% of traffic</Button>}
                      {canApply && running(c.requested) && <span className="self-center text-xs text-muted-foreground">A trial for {c.requested} is running</span>}
                      {canApply && (statusOf(c, o) === "new" || statusOf(c, o) === "seen") && (
                        <Button size="sm" variant="ghost" disabled={pending} onClick={() => run(() => setSuggestionStatus({ useCase: c.useCase, model: c.model, optionModel: o.model }, "dismissed"))}>Dismiss</Button>
                      )}
                    </div>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </>
      )}

      <Dialog isOpen={!!trial} onClose={() => setTrial(null)} title={trial ? `Try ${trial.option.model} on ${TRIAL_SPLIT_PCT}% of traffic?` : ""}>
        {trial && (
          <div className="flex flex-col gap-4">
            <p className="text-sm">This adds a rule to {project?.name}: {TRIAL_SPLIT_PCT}% of the requests for <span className="font-mono">{trial.card.requested}</span> will run on <span className="font-mono">{trial.option.model}</span>, the rest stay as they are.
              It also creates two quality monitors that judge the answers of both models. After {TRIAL_MIN_DAYS} days you compare them here and choose Apply or Discard.</p>
            <p role="note" className="rounded-lg bg-secondary p-3 text-sm">Judging costs a little (each monitor stops at $1 a day) and needs request bodies to be stored. The rule changes what runs for real users on {TRIAL_SPLIT_PCT}% of requests.</p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setTrial(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => run(() => startTrial(trial.card.requested, trial.card.model, trial.option.model, trial.card.useCase), () => setTrial(null))}>Start trial</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={!!ending} onClose={() => setEnding(null)} title={ending ? (ending.how === "apply" ? `Use ${ending.t.candidate} for every ${ending.t.requested} request?` : `Discard the trial of ${ending.t.candidate}?`) : ""}>
        {ending && (
          <div className="flex flex-col gap-4">
            <p className="text-sm">{ending.how === "apply"
              ? `The trial's rule becomes a normal rule: every request for ${ending.t.requested} will run on ${ending.t.candidate}. You can turn the rule off on the Model rules page.`
              : `The trial's rule is deleted, so ${ending.t.requested} goes back to what it was. The two monitors are paused.`}</p>
            {ending.t.verdict.state !== "good" && ending.how === "apply" && <p role="note" className="rounded-lg bg-secondary p-3 text-sm">{ending.t.verdict.text}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEnding(null)}>Cancel</Button>
              <Button disabled={pending} variant={ending.how === "apply" ? "default" : "destructive"} onClick={() => run(() => (ending.how === "apply" ? applyTrial(ending.t.id) : discardTrial(ending.t.id)), () => setEnding(null))}>{ending.how === "apply" ? "Apply" : "Discard"}</Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog isOpen={!!apply} onClose={() => setApply(null)} title={apply ? `Use ${apply.option.model} instead of ${apply.card.requested}?` : ""}>
        {apply && (
          <div className="flex flex-col gap-4">
            <p className="text-sm">This adds a model rule to {project?.name}: every request for <span className="font-mono">{apply.card.requested}</span> will run on <span className="font-mono">{apply.option.model}</span>. You can turn the rule off on the Model rules page.</p>
            {(() => {
              const others = (cards ?? []).filter((c) => c.requested === apply.card.requested && c !== apply.card);
              return others.length > 0 && (
                <p role="note" className="rounded-lg bg-secondary p-3 text-sm">
                  Rules match the model name, not the use case, so this also changes: {others.map((o) => `${useCaseLabel(o.useCase)} (${o.requests.toLocaleString()} requests)`).join(", ")}.
                </p>
              );
            })()}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setApply(null)}>Cancel</Button>
              <Button disabled={pending} onClick={() => start(async () => {
                const r = await applyRecommendation(apply.card.requested, apply.option.model, `${useCaseLabel(apply.card.useCase)}: quality ${q2(apply.option.quality)} vs ${q2(apply.card.quality ?? 0)}.`);
                setFlash(r.ok ? { kind: "success", text: r.message ?? "Rule created." } : { kind: "danger", text: r.error });
                setApply(null);
              })}>Create rule</Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
