import Link from "next/link";
import { PiggyBank } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@gateway/ui/components/page-header";
import { StatCard } from "@/components/stat-card";
import { Button } from "@gateway/ui/components/ui/button";
import { money, type Insight } from "@/lib/insights-math";
import { ReadinessCard } from "@/components/readiness-card";
import type { Step } from "@/lib/readiness";

export function SavingsView({ insights, error, readiness }: { readiness?: Step[]; insights: Insight[] | null; error: string | null }) {
  const total = (insights ?? []).reduce((s, i) => s + (i.usdPerMonth ?? 0), 0);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Savings" description="Where your last 30 days of traffic could cost less. Every figure is an estimate; nothing changes until you press a button." />
      <ReadinessCard steps={readiness} page="savings" />
      {error && <p role="alert" className="rounded-lg border border-destructive/40 p-3 text-sm text-destructive">{error}</p>}
      {insights && insights.length === 0 && <div className="rounded-xl border"><EmptyState icon={PiggyBank} title="No savings found" hint="Either traffic is efficient or there is not enough yet. Check back after more requests." /></div>}
      {insights && insights.length > 0 && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <StatCard label="Possible savings per month" value={<span data-testid="savings-total" data-value={total}>{money(total)}</span>} />
            <StatCard label="Ideas" value={<span data-testid="savings-count">{insights.length}</span>} />
          </div>
          <ul className="flex flex-col gap-4">
            {insights.map((i) => (
              <li key={i.kind} data-testid="insight-card" data-kind={i.kind} data-usd={i.usdPerMonth ?? ""} data-requests={i.requests} className="flex flex-col gap-3 rounded-xl border bg-card p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <h2 className="text-base font-semibold">{i.title}</h2>
                  <span className="font-mono text-lg font-semibold" aria-label="Estimated saving per month">{money(i.usdPerMonth)}<span className="text-xs font-normal text-muted-foreground"> / month</span></span>
                </div>
                <p className="text-sm">{i.what}</p>
                <p className="text-sm text-muted-foreground">{i.why}</p>
                <div><Button asChild variant="outline" size="sm"><Link href={i.action.href}>{i.action.label}</Link></Button></div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
