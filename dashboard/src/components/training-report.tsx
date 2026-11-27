import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { usd } from "@/lib/relabel";
import { maskCountsText } from "@/lib/training-samples";
import { reportAddsUp, removedLines, type BuildReport } from "@/lib/training-build";

/** The health report of a training dataset build, in plain words (Phase 5, F5). */
export function TrainingReport({ report }: { report: BuildReport }) {
  const removed = removedLines(report.removed ?? {});
  const masked = maskCountsText(report.masked ?? {});
  const mix = Object.entries(report.use_cases ?? {}).sort((a, b) => b[1] - a[1]);
  return (
    <Card data-testid="health-report">
      <CardHeader>
        <CardTitle>Health report</CardTitle>
        <CardDescription>
          {report.read.toLocaleString("en-US")} samples looked at, <strong>{report.kept.toLocaleString("en-US")} kept</strong>: {report.train.toLocaleString("en-US")} for training and {report.held_out.toLocaleString("en-US")} held back for testing.
          {report.from ? ` From ${report.from} to ${report.to}.` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6 text-sm sm:grid-cols-3">
        <div>
          <h3 className="mb-1 font-medium">Left out</h3>
          {removed.length === 0 ? <p className="text-muted-foreground">Nothing was left out.</p> : <ul className="list-disc pl-5">{removed.map((l) => <li key={l}>{l}</li>)}</ul>}
          {!reportAddsUp(report) && <p className="mt-1 text-muted-foreground">These numbers do not add up to the samples looked at; please tell support.</p>}
        </div>
        <div>
          <h3 className="mb-1 font-medium">What is in it</h3>
          <ul className="list-disc pl-5">
            <li>{mix.length ? mix.map(([k, n]) => `${k}: ${n.toLocaleString("en-US")}`).join(", ") : "No use cases"}</li>
            <li>{report.avg_score === null ? "No quality scores yet" : `Average quality score ${report.avg_score.toFixed(2)} (${report.scored.toLocaleString("en-US")} scored)`}</li>
            <li>Tokens per example: typically {report.tokens.p50.toLocaleString("en-US")}, longest 5% above {report.tokens.p95.toLocaleString("en-US")}; {report.tokens.total.toLocaleString("en-US")} in all</li>
          </ul>
        </div>
        <div>
          <h3 className="mb-1 font-medium">Privacy</h3>
          <p>{masked ? `Masked before saving: ${masked}.` : "Nothing needed masking."}</p>
          {report.warnings.length > 0 && (
            <div role="note" className="mt-2 rounded-md border p-2"><strong>Worth knowing</strong><ul className="list-disc pl-5">{report.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>
          )}
        </div>
        {report.relabel && (
          <div className="sm:col-span-3" data-testid="relabel-report">
            <h3 className="mb-1 font-medium">Rewritten answers</h3>
            {report.relabel.weak === 0
              ? <p>Rewriting was on, but no answer was weak, so nothing was sent to {report.relabel.model} and nothing was charged.</p>
              : (
                <p>
                  {report.relabel.rewritten.toLocaleString("en-US")} of {report.relabel.weak.toLocaleString("en-US")} weak answers were rewritten with <strong>{report.relabel.model}</strong>, which cost <strong>{usd(report.relabel.cost_usd)}</strong>
                  {" "}(you set a cap of {usd(report.relabel.cap_usd)}; the estimate was {usd(report.relabel.estimate_usd)}).
                  {report.relabel.stopped_because === "budget" && ` The cap was reached, so ${report.relabel.skipped_budget.toLocaleString("en-US")} were left out.`}
                  {report.relabel.stopped_because === "credit" && ` Your credit ran out, so ${report.relabel.skipped_budget.toLocaleString("en-US")} were left out.`}
                  {report.relabel.failed > 0 && ` ${report.relabel.failed.toLocaleString("en-US")} could not be rewritten and were left out.`}
                  {" "}Each rewritten example keeps the original answer, and the dataset page says which model wrote the answer we want.
                </p>
              )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
