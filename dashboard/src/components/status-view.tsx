"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { PageHeader } from "@gateway/ui/components/page-header";
import { TableFrame, Tone } from "@gateway/ui/components/form";
import { Card, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import type { Level, StatusSnapshot } from "@/lib/status-types";

const LABEL: Record<Level, string> = { operational: "Operational", degraded: "Degraded", outage: "Outage", no_data: "No data", unknown: "Unknown" };
const TONE: Record<Level, "good" | "warn" | "bad" | "neutral"> = { operational: "good", degraded: "warn", outage: "bad", no_data: "neutral", unknown: "neutral" };
const BAR: Record<Level, string> = { operational: "bg-success", degraded: "bg-warning", outage: "bg-destructive", no_data: "bg-secondary", unknown: "bg-secondary" };
const BANNER: Record<Level, string> = {
  operational: "All systems operational",
  degraded: "Some systems are degraded",
  outage: "Service disruption: some models are failing",
  no_data: "No data yet",
  unknown: "Status is temporarily unavailable",
};

// the banner takes the color of the overall state: green, amber or red at a glance
const BANNER_TONE: Record<Level, string> = { operational: "border-success/40", degraded: "border-warning/60", outage: "border-destructive/60", no_data: "", unknown: "" };

function duration(from: string, to: string | null): string {
  const s = Math.max(0, ((to ? new Date(to) : new Date()).getTime() - new Date(from).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

export function StatusView({ snap }: { snap: StatusSnapshot | null }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), 30_000); // live: re-read every 30 s
    return () => clearInterval(t);
  }, [router]);

  const overall: Level = snap?.overall ?? "unknown";
  const mins = snap ? Math.round(snap.window_seconds / 60) : 5;
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-8">
      <PageHeader title="AI Gateway status" description="Live health of the gateway and the model providers behind it, measured from real traffic." />

      <Card data-testid="overall-banner" data-level={overall} className={BANNER_TONE[overall]}>
        <CardHeader>
          <CardTitle className="flex items-center gap-3 text-lg">
            <span aria-hidden className={`inline-block size-2.5 rounded-full ${BAR[overall]}`} />
            {snap ? BANNER[overall] : BANNER.unknown}
          </CardTitle>
          <CardDescription>{snap ? `Updated ${snap.generated_at.slice(11, 19)} UTC · provider health looks at the last ${mins} minutes` : "The status service has not published yet. Please check back shortly."}</CardDescription>
        </CardHeader>
      </Card>

      {snap && (
        <>
          <section className="flex flex-col gap-3" aria-labelledby="st-providers">
            <h2 id="st-providers" className="text-lg font-semibold tracking-tight">Providers</h2>
            <TableFrame>
              <Table aria-label="Provider status">
                <TableHeader><TableRow><TableHead>Provider</TableHead><TableHead>Status</TableHead><TableHead>Last {mins} min</TableHead><TableHead>{snap.history.days.length}-day history</TableHead></TableRow></TableHeader>
                <TableBody>
                  {snap.providers.length === 0 && <TableRow><TableCell colSpan={4} className="text-muted-foreground">No provider traffic yet.</TableCell></TableRow>}
                  {snap.providers.map((p) => {
                    const days = snap.history.providers[p.name] ?? [];
                    const withData = days.filter((d) => d.status !== "no_data");
                    const uptime = withData.length ? withData.reduce((a, d) => a + d.uptime_pct, 0) / withData.length : null;
                    return (
                      <TableRow key={p.name}>
                        <TableCell className="font-medium" data-testid={`provider-${p.name}`}>{p.name}</TableCell>
                        <TableCell><span data-testid={`provider-status-${p.name}`}><Tone tone={TONE[p.status]}>{LABEL[p.status]}</Tone></span></TableCell>
                        <TableCell className="text-sm">
                          {p.attempts === 0 ? "No recent traffic" : `${p.failure_rate_pct}% failed (${p.failures} of ${p.attempts})`}
                          {p.routes_open > 0 && <div className="text-xs text-muted-foreground">{p.routes_open} of {p.routes_total} routes circuit-broken</div>}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <div className="flex h-6 items-end gap-px">
                              {(days.length ? days : snap.history.days.map((d) => ({ date: d, status: "no_data" as Level, uptime_pct: 0, attempts: 0 }))).map((d) => (
                                <div key={d.date} className={`h-full w-1.5 rounded-sm ${BAR[d.status]}`} title={`${d.date}: ${d.status === "no_data" ? "no data" : `${d.status}, ${d.uptime_pct}% of hours fully operational`}`} />
                              ))}
                            </div>
                            <span className="font-mono text-xs text-muted-foreground">{uptime === null ? "" : `${uptime.toFixed(1)}%`}</span>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableFrame>
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="st-models">
            <h2 id="st-models" className="text-lg font-semibold tracking-tight">Models</h2>
            <TableFrame>
              <Table aria-label="Model status">
                <TableHeader><TableRow><TableHead>Model</TableHead><TableHead>Status</TableHead><TableHead>Last 15 min</TableHead></TableRow></TableHeader>
                <TableBody>
                  {snap.models.length === 0 && <TableRow><TableCell colSpan={3} className="text-muted-foreground">No model traffic yet.</TableCell></TableRow>}
                  {snap.models.map((m) => (
                    <TableRow key={m.name}>
                      <TableCell><code className="text-xs">{m.name}</code></TableCell>
                      <TableCell><span data-testid={`model-status-${m.name}`}><Tone tone={TONE[m.status]}>{LABEL[m.status]}</Tone></span></TableCell>
                      <TableCell className="text-sm">{m.requests} requests · {m.error_rate_pct}% failed</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableFrame>
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="st-incidents">
            <h2 id="st-incidents" className="text-lg font-semibold tracking-tight">Recent incidents (7 days)</h2>
            {snap.incidents.length === 0 ? (
              <p className="text-sm text-muted-foreground">No incidents in the last 7 days.</p>
            ) : (
              <TableFrame>
                <Table aria-label="Recent incidents">
                  <TableHeader><TableRow><TableHead>Provider</TableHead><TableHead>Severity</TableHead><TableHead>Started (UTC)</TableHead><TableHead>Duration</TableHead><TableHead className="text-right">Peak failure rate</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {snap.incidents.map((i) => (
                      <TableRow key={`${i.provider}-${i.started_at}`}>
                        <TableCell className="font-medium">{i.provider}</TableCell>
                        <TableCell><Tone tone={TONE[i.status]}>{LABEL[i.status]}{i.ended_at ? "" : " · ongoing"}</Tone></TableCell>
                        <TableCell className="font-mono text-xs">{i.started_at.slice(0, 16).replace("T", " ")}</TableCell>
                        <TableCell>{duration(i.started_at, i.ended_at)}</TableCell>
                        <TableCell className="text-right font-mono">{i.peak_failure_rate_pct}%</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableFrame>
            )}
          </section>
        </>
      )}
      <p className="text-xs text-muted-foreground">A provider outage that our automatic failover absorbs shows here as degraded; &quot;disruption&quot; means requests to a model are actually failing. Data comes from our own traffic and refreshes every 30 seconds.</p>
    </div>
  );
}
