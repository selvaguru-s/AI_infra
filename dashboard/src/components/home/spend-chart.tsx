"use client";

import Link from "next/link";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import type { DayRow } from "@/lib/usage";

const usd = (n: number) => `$${n >= 1 ? n.toFixed(2) : n.toFixed(3)}`;
const TIP = { background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, color: "var(--popover-foreground)", fontSize: 12 } as const;

/** Spend per day for the last 7 days. The drawing is hidden from screen readers; the same numbers are in a table for them. */
export function SpendChart({ days }: { days: DayRow[] | null }) {
  const total = (days ?? []).reduce((a, d) => a + d.costUsd, 0);
  const requests = (days ?? []).reduce((a, d) => a + d.requests, 0);
  const peak = (days ?? []).reduce<DayRow | null>((m, d) => (!m || d.costUsd > m.costUsd ? d : m), null);
  return (
    <Card className="h-full min-w-0 gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Spend, last 7 days</CardTitle>
        <CardDescription className="text-xs">Per day, in US dollars. <Link href="/usage" className="underline underline-offset-4">Open Usage</Link></CardDescription>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3 px-4">
        {days === null ? <p className="text-sm text-muted-foreground">Not available right now.</p>
          : days.length === 0 ? <p className="text-sm text-muted-foreground">No requests in the last 7 days.</p>
          : (
            <>
              <div className="grid grid-cols-3 gap-3">
                {[["Total spend", usd(total)], ["Requests", requests.toLocaleString("en-US")], ["Busiest day", peak ? `${peak.day.slice(5)} · ${usd(peak.costUsd)}` : "—"]].map(([k, v]) => (
                  <div key={k} className="min-w-0"><div className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{k}</div><div className="truncate font-mono text-sm font-semibold">{v}</div></div>
                ))}
              </div>
              <div aria-hidden className="relative min-h-36 flex-1">
                <div className="absolute inset-0"><ResponsiveContainer width="100%" height="100%">
                  <BarChart data={days} accessibilityLayer={false}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} stroke="currentColor" fontSize={11} />
                    <YAxis tickFormatter={(v: number) => usd(v)} stroke="currentColor" fontSize={11} width={52} />
                    <Tooltip formatter={(v) => usd(Number(v))} contentStyle={TIP} cursor={{ fill: "var(--secondary)", opacity: 0.6 }} />
                    <Bar dataKey="costUsd" name="Spend" fill="var(--brand)" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer></div>
              </div>
              <table className="sr-only">
                <caption>Spend and requests per day, last 7 days</caption>
                <thead><tr><th>Day</th><th>Requests</th><th>Spend</th></tr></thead>
                <tbody>{days.map((d) => (<tr key={d.day}><td>{d.day}</td><td>{d.requests}</td><td>{usd(d.costUsd)}</td></tr>))}</tbody>
              </table>
            </>
          )}
      </CardContent>
    </Card>
  );
}
