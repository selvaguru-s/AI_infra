import { Tone } from "@gateway/ui/components/form";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import { explainWinner, type RoutingDecision } from "@/lib/routing-math";
import { useCaseLabel } from "@/lib/usecase";

const usd = (v: number) => (v >= 0.01 ? `$${v.toFixed(3)}` : v > 0 ? `$${v.toFixed(5)}` : "$0");

/** One routing decision: what the router saw, how every candidate scored, and why the others were left out. */
export function RoutingDetail({ d, label = "Routing decision" }: { d: RoutingDecision; label?: string }) {
  return (
    <div className="flex flex-col gap-3" data-testid="routing-detail">
      <p className="text-sm" data-testid="routing-summary">
        Task <span className="font-medium">{useCaseLabel(d.task === "general" ? "" : d.task)}</span>
        {d.taskSource && <span className="text-muted-foreground"> (found by {d.taskSource === "rule" ? "a rule" : d.taskSource === "centroid" ? "similarity" : d.taskSource})</span>}
        {d.difficulty > 0 && <> · difficulty {d.difficulty} of 5</>} · goal <span className="font-medium">{d.goal}</span> · quality floor {d.floor.toFixed(2)}
        {d.session && <> · session by {d.session}</>}
      </p>
      <p className="text-sm text-muted-foreground" data-testid="routing-why">{explainWinner(d)}</p>
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            <TableHead>Model</TableHead><TableHead className="text-right">Score</TableHead><TableHead className="text-right">Quality</TableHead>
            <TableHead className="text-right">Est. cost</TableHead><TableHead className="text-right">p95</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {d.ranked.map((c) => (
            <TableRow key={c.model} data-testid="routing-candidate" data-model={c.model} data-score={c.score} data-chosen={c.model === d.chosen}>
              <TableCell>
                <code className={c.model === d.chosen ? "font-semibold" : ""}>{c.model}</code>
                {c.model === d.chosen && <> <Tone tone="good">Chosen</Tone></>}
              </TableCell>
              <TableCell className="text-right font-mono">{c.score.toFixed(3)}</TableCell>
              <TableCell className="text-right font-mono">
                {c.quality.toFixed(2)}
                <div className="font-sans text-xs text-muted-foreground">{c.qualitySource === "tenant" ? `your data (${c.samples})` : "our baseline"}</div>
              </TableCell>
              <TableCell className="text-right font-mono">{usd(c.costUsd)}</TableCell>
              <TableCell className="text-right font-mono">{c.p95Ms ? `${Math.round(c.p95Ms)} ms` : "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {d.dropped.length > 0 && (
        <div>
          <p className="text-sm font-medium">Left out ({d.dropped.length})</p>
          <ul className="mt-1 grid gap-x-6 gap-y-0.5 text-sm text-muted-foreground sm:grid-cols-2" data-testid="routing-dropped">
            {d.dropped.map((x) => <li key={x.model}><code>{x.model}</code>: {x.reason}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
