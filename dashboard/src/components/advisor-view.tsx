"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Lightbulb } from "lucide-react";
import { applyRecommendation } from "@/app/(app)/advisor-actions";
import { Dialog } from "@/components/dialog";
import { EmptyState } from "@/components/empty-state";
import { Tone } from "@/components/form";
import { FlashAlert, type Flash } from "@/components/notice";
import { PageHeader } from "@/components/page-header";
import { StatCard } from "@/components/stat-card";
import { Button } from "@/components/ui/button";
import { MIN_SAMPLES, totalSavings, type Card, type Option } from "@/lib/advisor-math";
import { money } from "@/lib/insights-math";
import { useCaseLabel } from "@/lib/usecase";

const pct = (v: number) => `${Math.round(v * 100)}%`;
const q2 = (v: number) => v.toFixed(2);

export function AdvisorView({ project, cards, error, canApply }: { project: { id: string; name: string } | null; cards: Card[] | null; error: string | null; canApply: boolean }) {
  const [flash, setFlash] = useState<Flash>(null);
  const [pending, start] = useTransition();
  const [apply, setApply] = useState<{ card: Card; option: Option } | null>(null);
  const savings = cards ? totalSavings(cards) : 0;
  const withOptions = cards?.filter((c) => c.status === "ok").length ?? 0;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Recommendations" description={`Which model to use for each kind of work${project ? ` in ${project.name}` : ""}, from the last 30 days of your own traffic and scores. Nothing changes until you press Apply.`} />
      <FlashAlert flash={flash} />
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
                    </div>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </>
      )}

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
