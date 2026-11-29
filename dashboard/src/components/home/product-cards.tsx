import Link from "next/link";
import { Bell, Lightbulb, Sparkles, Wand2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import { Badge } from "@gateway/ui/components/ui/badge";
import { IconCircle } from "@/components/icon-circle";
import type { LucideIcon } from "lucide-react";

export type OwnModelBrief = { id: string; name: string; version: number; statusWord: string };
export type Tip = { title: string; what: string; usdPerMonth: number | null };

function Row({ icon, title, children, href, cta }: { icon: LucideIcon; title: string; children: React.ReactNode; href: string; cta: string }) {
  return (
    <li className="flex items-start gap-3">
      <IconCircle icon={icon} size="sm" />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs text-muted-foreground">{children}</div>
        <Link href={href} className="mt-1 inline-block text-xs underline underline-offset-4">{cta} →</Link>
      </div>
    </li>
  );
}

/** What else the product can do for this organization: the goal pages, one saving tip, own models and alerts. */
export function ProductCards({ tip, ownModels, firingAlerts, showIntelligence }: { tip: Tip | null; ownModels: OwnModelBrief[]; firingAlerts: number; showIntelligence: boolean }) {
  return (
    <Card className="min-w-0 gap-3 py-4">
      <CardHeader className="px-4"><CardTitle className="text-sm">Make it better and cheaper</CardTitle></CardHeader>
      <CardContent className="px-4">
        <ul className="flex flex-col gap-4">
          {showIntelligence && <Row icon={Wand2} title="Start here" href="/intelligence" cta="Pick a goal">Spend less, check quality, try a new model or keep prompts out of your code, each with a short checklist.</Row>}
          {showIntelligence && tip && (
            <Row icon={Lightbulb} title={tip.title} href="/savings" cta="See savings">{tip.what}{tip.usdPerMonth !== null && <> About <b className="text-foreground">${Math.round(tip.usdPerMonth).toLocaleString("en-US")}</b> a month.</>}</Row>
          )}
          {ownModels.length > 0 && (
            <Row icon={Sparkles} title="Your own models" href="/own-models" cta="Open own models">
              <span className="flex flex-wrap gap-1">{ownModels.map((m) => (<Badge key={m.id} variant="outline" className="font-normal">{m.name} v{m.version}: {m.statusWord}</Badge>))}</span>
            </Row>
          )}
          {showIntelligence && (
            <Row icon={Bell} title={firingAlerts > 0 ? `${firingAlerts} ${firingAlerts === 1 ? "alert is" : "alerts are"} firing` : "No alerts firing"} href="/alerts" cta="Open Alerts">
              {firingAlerts > 0 ? "Something needs a look." : "Everything is within your limits."}
            </Row>
          )}
        </ul>
      </CardContent>
    </Card>
  );
}
