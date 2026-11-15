"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Card, Chip, Table } from "@heroui/react";
import { Sparkles } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { ThemeSwitch } from "@/components/theme-switch";
import type { Level, StatusSnapshot } from "@/lib/status-types";

const LABEL: Record<Level, string> = { operational: "Operational", degraded: "Degraded", outage: "Outage", no_data: "No data", unknown: "Unknown" };
const COLOR: Record<Level, "success" | "warning" | "danger" | "default"> = { operational: "success", degraded: "warning", outage: "danger", no_data: "default", unknown: "default" };
const BAR: Record<Level, string> = { operational: "bg-success", degraded: "bg-warning", outage: "bg-danger", no_data: "bg-default", unknown: "bg-default" };
const BANNER: Record<Level, string> = {
  operational: "All systems operational",
  degraded: "Some systems are degraded",
  outage: "Service disruption: some models are failing",
  no_data: "No data yet",
  unknown: "Status is temporarily unavailable",
};

// the banner takes the color of the overall state: green, amber or red at a glance
const BANNER_TONE: Record<Level, string> = { operational: "border-success/40 bg-success/10", degraded: "border-warning/50 bg-warning/10", outage: "border-danger/50 bg-danger/10", no_data: "border-border", unknown: "border-border" };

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
  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 p-4 md:p-8">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-2.5 font-display text-lg font-semibold"><span aria-hidden className="flex size-8 items-center justify-center rounded-[10px] bg-accent text-accent-foreground"><Sparkles size={18} /></span>AI Gateway</span>
        <ThemeSwitch />
      </div>
      <PageHeader title="AI Gateway status" description="Live health of the gateway and the model providers behind it, measured from real traffic." />

      <Card data-testid="overall-banner" data-level={overall} className={`rounded-[var(--radius-panel)] border ${BANNER_TONE[overall]}`}>
        <Card.Header>
          <Card.Title className="flex items-center gap-3">
            <span className={`inline-block size-3 rounded-full ${BAR[overall]}`} />
            {snap ? BANNER[overall] : BANNER.unknown}
          </Card.Title>
          <Card.Description>{snap ? `Updated ${snap.generated_at.slice(11, 19)} UTC · provider health looks at the last ${Math.round(snap.window_seconds / 60)} minutes` : "The status service has not published yet. Please check back shortly."}</Card.Description>
        </Card.Header>
      </Card>

      {snap && (
        <>
          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">Providers</h2>
            <Table.Root>
              <Table.ScrollContainer>
                <Table.Content aria-label="Provider status">
                  <Table.Header>
                    <Table.Column id="name" isRowHeader>Provider</Table.Column>
                    <Table.Column id="status">Status</Table.Column>
                    <Table.Column id="detail">Last {Math.round(snap.window_seconds / 60)} min</Table.Column>
                    <Table.Column id="history">{snap.history.days.length}-day history</Table.Column>
                  </Table.Header>
                  <Table.Body renderEmptyState={() => <span className="p-4 text-muted">No provider traffic yet.</span>}>
                    {snap.providers.map((p) => {
                      const days = snap.history.providers[p.name] ?? [];
                      const withData = days.filter((d) => d.status !== "no_data");
                      const uptime = withData.length ? withData.reduce((a, d) => a + d.uptime_pct, 0) / withData.length : null;
                      return (
                        <Table.Row key={p.name} id={p.name}>
                          <Table.Cell data-testid={`provider-${p.name}`}>{p.name}</Table.Cell>
                          <Table.Cell><Chip size="sm" color={COLOR[p.status]} data-testid={`provider-status-${p.name}`}>{LABEL[p.status]}</Chip></Table.Cell>
                          <Table.Cell className="text-sm">
                            {p.attempts === 0 ? "No recent traffic" : `${p.failure_rate_pct}% failed (${p.failures} of ${p.attempts})`}
                            {p.routes_open > 0 && <div className="text-xs text-muted">{p.routes_open} of {p.routes_total} routes circuit-broken</div>}
                          </Table.Cell>
                          <Table.Cell>
                            <div className="flex items-center gap-2">
                              <div className="flex h-6 items-end gap-px">
                                {(days.length ? days : snap.history.days.map((d) => ({ date: d, status: "no_data" as Level, uptime_pct: 0, attempts: 0 }))).map((d) => (
                                  <div key={d.date} className={`h-full w-1.5 rounded-sm ${BAR[d.status]}`} title={`${d.date}: ${d.status === "no_data" ? "no data" : `${d.status}, ${d.uptime_pct}% of hours fully operational`}`} />
                                ))}
                              </div>
                              <span className="text-xs text-muted">{uptime === null ? "" : `${uptime.toFixed(1)}%`}</span>
                            </div>
                          </Table.Cell>
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table.Root>
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">Models</h2>
            <Table.Root>
              <Table.ScrollContainer>
                <Table.Content aria-label="Model status">
                  <Table.Header>
                    <Table.Column id="name" isRowHeader>Model</Table.Column>
                    <Table.Column id="status">Status</Table.Column>
                    <Table.Column id="detail">Last 15 min</Table.Column>
                  </Table.Header>
                  <Table.Body renderEmptyState={() => <span className="p-4 text-muted">No model traffic yet.</span>}>
                    {snap.models.map((m) => (
                      <Table.Row key={m.name} id={m.name}>
                        <Table.Cell><code>{m.name}</code></Table.Cell>
                        <Table.Cell><Chip size="sm" color={COLOR[m.status]} data-testid={`model-status-${m.name}`}>{LABEL[m.status]}</Chip></Table.Cell>
                        <Table.Cell className="text-sm">{m.requests} requests · {m.error_rate_pct}% failed</Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table.Root>
          </section>

          <section className="flex flex-col gap-2">
            <h2 className="text-lg font-medium">Recent incidents (7 days)</h2>
            {snap.incidents.length === 0 ? (
              <p className="text-sm text-muted">No incidents in the last 7 days.</p>
            ) : (
              <Table.Root>
                <Table.ScrollContainer>
                  <Table.Content aria-label="Recent incidents">
                    <Table.Header>
                      <Table.Column id="provider" isRowHeader>Provider</Table.Column>
                      <Table.Column id="level">Severity</Table.Column>
                      <Table.Column id="started">Started (UTC)</Table.Column>
                      <Table.Column id="dur">Duration</Table.Column>
                      <Table.Column id="peak">Peak failure rate</Table.Column>
                    </Table.Header>
                    <Table.Body>
                      {snap.incidents.map((i) => (
                        <Table.Row key={`${i.provider}-${i.started_at}`} id={`${i.provider}-${i.started_at}`}>
                          <Table.Cell>{i.provider}</Table.Cell>
                          <Table.Cell><Chip size="sm" color={COLOR[i.status]}>{LABEL[i.status]}{i.ended_at ? "" : " · ongoing"}</Chip></Table.Cell>
                          <Table.Cell>{i.started_at.slice(0, 16).replace("T", " ")}</Table.Cell>
                          <Table.Cell>{duration(i.started_at, i.ended_at)}</Table.Cell>
                          <Table.Cell>{i.peak_failure_rate_pct}%</Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table.Content>
                </Table.ScrollContainer>
              </Table.Root>
            )}
          </section>
        </>
      )}
      <footer className="text-xs text-muted">A provider outage that our automatic failover absorbs shows here as degraded; &quot;disruption&quot; means requests to a model are actually failing. Data comes from our own traffic and refreshes every 30 seconds.</footer>
    </main>
  );
}
