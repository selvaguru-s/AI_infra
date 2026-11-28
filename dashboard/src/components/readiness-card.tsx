import Link from "next/link";
import { Check, Circle } from "lucide-react";
import { openSteps, type Step } from "@/lib/readiness";

/**
 * "What is missing" (I2): shown at the top of an Intelligence page only while something it needs is missing. Every step says Done or Not yet in
 * words (never colour alone), shows its numbers, and gives a link or a plain hint for the fix. When nothing is missing it renders nothing.
 */
export function ReadinessCard({ steps, page }: { steps: Step[] | undefined; page: string }) {
  if (!steps || openSteps(steps).length === 0) return null;
  return (
    <section aria-labelledby={`ready-${page}`} data-testid="readiness" className="rounded-lg border border-warning/40 bg-warning/10 p-4">
      <h2 id={`ready-${page}`} className="text-sm font-semibold">What this page still needs</h2>
      <ul className="mt-2 flex flex-col gap-2 text-sm">
        {steps.map((s) => (
          <li key={s.id} data-testid="readiness-step" data-done={s.done} className="flex items-start gap-2">
            {s.done ? <Check className="mt-0.5 size-4 shrink-0" aria-hidden /> : <Circle className="mt-0.5 size-4 shrink-0" aria-hidden />}
            <span>
              <b>{s.done ? "Done" : "Not yet"}:</b> {s.text}{s.progress ? <span className="text-muted-foreground"> ({s.progress})</span> : null}
              {!s.done && s.fix ? <> <Link href={s.fix.href} className="underline">{s.fix.label}</Link>.</> : null}
              {!s.done && !s.fix && s.hint ? <span className="text-muted-foreground"> {s.hint}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
