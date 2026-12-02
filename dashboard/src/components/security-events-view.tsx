"use client";

import Link from "next/link";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { PageHeader } from "@gateway/ui/components/page-header";
import { TableFrame } from "@gateway/ui/components/form";
import { Alert, AlertDescription } from "@gateway/ui/components/ui/alert";
import { Button } from "@gateway/ui/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@gateway/ui/components/ui/table";
import type { SecurityOverview } from "@/lib/security-events";
import { coverageSentence, DAYS_LABEL, EVENT_DAYS, headline, OUTCOME_LABEL, OUTCOME_ORDER, type EventFilters, type Outcome } from "@/lib/security-events-shape";

const TIP = { background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, color: "var(--popover-foreground)", fontSize: 12 } as const;
// Colour only says what happened (red refused, amber changed, grey watched); the words are always there too.
const COLOR: Record<Outcome, string> = { block: "var(--destructive)", mask: "oklch(0.75 0.15 75)", flag: "var(--muted-foreground)", skipped: "var(--border)" };
const n = (v: number) => v.toLocaleString("en-US");

function href(f: EventFilters) { return `/security/events?days=${f.days}&scope=${f.scope}`; }

/** Phase 4 G15: what the security guardrails found. The chart is drawn for the eye and hidden from screen readers; every number is also in a table. */
export function SecurityEventsView({ overview, filters, orgName, projectName }: { overview: SecurityOverview | null; filters: EventFilters; orgName: string; projectName: string | null }) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <PageHeader title="Security events" description="What your security guardrails found in requests and answers, and how that compares with Azure's own content filter. The gateway records the kind and the number, never what was written. Events are kept as long as your request logs (Settings)." />
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Choose what to show">
        {EVENT_DAYS.map((d) => (
          <Button key={d} asChild size="sm" variant={filters.days === d ? "default" : "outline"}>
            <Link href={href({ ...filters, days: d })} aria-current={filters.days === d ? "true" : undefined}>{DAYS_LABEL[d]}</Link>
          </Button>
        ))}
        <span className="mx-1 h-5 w-px bg-border" aria-hidden />
        <Button asChild size="sm" variant={filters.scope === "org" ? "default" : "outline"}><Link href={href({ ...filters, scope: "org" })} aria-current={filters.scope === "org" ? "true" : undefined}>{orgName}</Link></Button>
        {projectName && <Button asChild size="sm" variant={filters.scope === "project" ? "default" : "outline"}><Link href={href({ ...filters, scope: "project" })} aria-current={filters.scope === "project" ? "true" : undefined}>This project: {projectName}</Link></Button>}
        <Button asChild size="sm" variant="ghost" className="ml-auto"><Link href="/security/review">Review findings</Link></Button>
        <Button asChild size="sm" variant="outline"><a href={`/security/events/export?days=${filters.days}&scope=${filters.scope}`}>Export CSV</a></Button>
        <Button asChild size="sm" variant="ghost"><Link href="/security">Change the guardrails</Link></Button>
      </div>
      {!overview ? (
        <Alert variant="destructive"><AlertDescription>The security events could not be loaded right now. Try again in a moment.</AlertDescription></Alert>
      ) : (
        <Body o={overview} filters={filters} />
      )}
    </div>
  );
}

function Body({ o, filters }: { o: SecurityOverview; filters: EventFilters }) {
  const empty = OUTCOME_ORDER.every((k) => o.totals[k].requests === 0);
  return (
    <>
      <p className="text-sm" data-testid="headline">{headline(o.totals, filters.days)}</p>
      <p className="text-sm text-muted-foreground" data-testid="coverage">{coverageSentence(o.coverage)}{o.coverage.unchecked > 0 && <> <Link href="/alerts" className="underline underline-offset-4">Get an alert when checks are not running</Link></>}</p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="tiles">
        {OUTCOME_ORDER.map((k) => (
          <Card key={k} className="gap-1 py-4" data-testid={`tile-${k}`}>
            <CardHeader className="px-4"><CardDescription className="text-xs">{OUTCOME_LABEL[k]}</CardDescription></CardHeader>
            <CardContent className="px-4">
              <div className="font-mono text-2xl font-semibold" data-testid={`tile-${k}-requests`}>{n(o.totals[k].requests)}</div>
              <div className="text-xs text-muted-foreground">requests{o.totals[k].findings !== o.totals[k].requests ? `, ${n(o.totals[k].findings)} findings` : ""}</div>
            </CardContent>
          </Card>
        ))}
      </div>
      {empty ? (
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">
          Nothing was found in this time. Either nothing needed attention, or no guardrail is on: <Link href="/security" className="underline underline-offset-4">choose guardrails</Link>.
        </CardContent></Card>
      ) : (
        <>
          <Card>
            <CardHeader><CardTitle>Over time</CardTitle><CardDescription>Requests per day, by what the guardrail did. Red: refused. Amber: changed. Grey: only watched.</CardDescription></CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div aria-hidden className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={o.days} accessibilityLayer={false}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" fontSize={11} />
                    <YAxis allowDecimals={false} stroke="currentColor" fontSize={11} width={36} />
                    <Tooltip contentStyle={TIP} cursor={{ fill: "var(--secondary)", opacity: 0.6 }} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    {(["block", "mask", "flag"] as const).map((k) => <Bar key={k} dataKey={k} name={OUTCOME_LABEL[k]} stackId="a" fill={COLOR[k]} />)}
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <TableFrame>
                <Table data-testid="days-table">
                  <caption className="sr-only">Requests per day by outcome</caption>
                  <TableHeader><TableRow><TableHead>Day</TableHead>{(["block", "mask", "flag"] as const).map((k) => <TableHead key={k} className="text-right">{OUTCOME_LABEL[k]}</TableHead>)}</TableRow></TableHeader>
                  <TableBody>{o.days.map((d) => (
                    <TableRow key={d.day}><TableCell className="font-mono">{d.day}</TableCell>{(["block", "mask", "flag"] as const).map((k) => <TableCell key={k} className="text-right font-mono">{n(d[k])}</TableCell>)}</TableRow>
                  ))}</TableBody>
                </Table>
              </TableFrame>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>By kind of finding</CardTitle><CardDescription>Requests, by guardrail and what it did.</CardDescription></CardHeader>
            <CardContent>
              <TableFrame>
                <Table data-testid="types-table">
                  <TableHeader><TableRow><TableHead>Guardrail</TableHead>{OUTCOME_ORDER.map((k) => <TableHead key={k} className="text-right">{OUTCOME_LABEL[k]}</TableHead>)}</TableRow></TableHeader>
                  <TableBody>{o.types.map((t) => (
                    <TableRow key={t.guardrail} data-testid={`type-${t.guardrail}`}><TableCell className="font-medium">{t.label}</TableCell>
                      {OUTCOME_ORDER.map((k) => <TableCell key={k} className="text-right font-mono">{n(t.counts[k])}</TableCell>)}</TableRow>
                  ))}</TableBody>
                </Table>
              </TableFrame>
            </CardContent>
          </Card>

          <div className="grid gap-6 md:grid-cols-2">
            <Card className="min-w-0">
              <CardHeader><CardTitle>Keys with the most findings</CardTitle><CardDescription>Which API keys sent or received what was found.</CardDescription></CardHeader>
              <CardContent>
                <TableFrame>
                  <Table data-testid="keys-table">
                    <TableHeader><TableRow><TableHead>Key</TableHead><TableHead className="text-right">Findings</TableHead><TableHead className="text-right">Requests refused</TableHead></TableRow></TableHeader>
                    <TableBody>{o.keys.length === 0 ? <TableRow><TableCell colSpan={3} className="text-muted-foreground">None.</TableCell></TableRow> : o.keys.map((k) => (
                      <TableRow key={k.id}><TableCell className="font-mono">{k.label}</TableCell><TableCell className="text-right font-mono">{n(k.findings)}</TableCell><TableCell className="text-right font-mono">{n(k.blocked)}</TableCell></TableRow>
                    ))}</TableBody>
                  </Table>
                </TableFrame>
              </CardContent>
            </Card>
            <Card className="min-w-0">
              <CardHeader><CardTitle>People with the most findings</CardTitle><CardDescription>By the end user id your code sends: the x-end-user-id header, the request’s own <code>user</code> field (<code>metadata.user_id</code> for Anthropic), or a “user” tag.</CardDescription></CardHeader>
              <CardContent>
                {o.users.length === 0 ? (
                  <p className="text-sm text-muted-foreground" data-testid="users-empty">No request in this time carries an end user id. Send <code>x-end-user-id: &lt;id&gt;</code> with your requests to see who triggers the guardrails.</p>
                ) : (
                  <TableFrame>
                    <Table data-testid="users-table">
                      <TableHeader><TableRow><TableHead>User</TableHead><TableHead className="text-right">Findings</TableHead><TableHead className="text-right">Requests refused</TableHead></TableRow></TableHeader>
                      <TableBody>{o.users.map((u) => (
                        <TableRow key={u.user}><TableCell className="font-mono break-all">{u.user}</TableCell><TableCell className="text-right font-mono">{n(u.findings)}</TableCell><TableCell className="text-right font-mono">{n(u.blocked)}</TableCell></TableRow>
                      ))}</TableBody>
                    </Table>
                  </TableFrame>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      )}

      <Card data-testid="compare">
        <CardHeader><CardTitle>Our checks and Azure&apos;s filter</CardTitle><CardDescription>Of {n(o.compare.total)} requests in this time. Azure&apos;s filter runs on its side whatever you set here; yours run in the gateway.</CardDescription></CardHeader>
        <CardContent>
          <TableFrame>
            <Table data-testid="compare-table">
              <TableHeader><TableRow><TableHead>Who</TableHead><TableHead>What happened</TableHead><TableHead className="text-right">Requests</TableHead></TableRow></TableHeader>
              <TableBody>
                <TableRow><TableCell>Our guardrails</TableCell><TableCell>Refused</TableCell><TableCell className="text-right font-mono" data-testid="cmp-ours-refused">{n(o.compare.oursRefused)}</TableCell></TableRow>
                <TableRow><TableCell>Our guardrails</TableCell><TableCell>Found something, nothing refused</TableCell><TableCell className="text-right font-mono" data-testid="cmp-ours-watched">{n(o.compare.oursWatched)}</TableCell></TableRow>
                <TableRow><TableCell>Azure&apos;s filter</TableCell><TableCell>Blocked the question</TableCell><TableCell className="text-right font-mono" data-testid="cmp-azure-input">{n(o.compare.azureInput)}</TableCell></TableRow>
                <TableRow><TableCell>Azure&apos;s filter</TableCell><TableCell>Filtered or cut the answer</TableCell><TableCell className="text-right font-mono" data-testid="cmp-azure-output">{n(o.compare.azureOutput)}</TableCell></TableRow>
                <TableRow><TableCell>Both</TableCell><TableCell>Flagged by us and filtered by Azure</TableCell><TableCell className="text-right font-mono" data-testid="cmp-both">{n(o.compare.both)}</TableCell></TableRow>
                <TableRow><TableCell>Only us</TableCell><TableCell>Found by our guardrails, not filtered by Azure</TableCell><TableCell className="text-right font-mono" data-testid="cmp-only-ours">{n(o.compare.onlyOurs)}</TableCell></TableRow>
                <TableRow><TableCell>Only Azure</TableCell><TableCell>Filtered by Azure, nothing found by us</TableCell><TableCell className="text-right font-mono" data-testid="cmp-only-azure">{n(o.compare.onlyAzure)}</TableCell></TableRow>
              </TableBody>
            </Table>
          </TableFrame>
          <p className="mt-3 text-xs text-muted-foreground">The two do not look for the same things, so a difference is not a mistake by either. “Found something” includes guardrails that only watch.</p>
        </CardContent>
      </Card>
    </>
  );
}
