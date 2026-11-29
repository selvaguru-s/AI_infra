import Link from "next/link";
import { ArrowRight, Sparkles, Tag } from "lucide-react";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@gateway/ui/components/ui/card";
import type { CatalogModel } from "@/lib/catalog";

const price = (usd: number) => (usd === 0 ? "Free" : `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`);
const href = (id: string) => `/models/${id.split("/").map(encodeURIComponent).join("/")}`;

/** The organization's own trained models that are live (Phase 5): each one is called by its name like any other model, at the price on its quote. */
export function YourModels({ models, requests }: { models: CatalogModel[]; requests: Record<string, string> }) {
  if (models.length === 0) return null;
  return (
    <section aria-labelledby="your-models-h" className="mb-6 flex flex-col gap-3" data-testid="your-models">
      <div>
        <h2 id="your-models-h" className="flex items-center gap-2 text-lg font-semibold tracking-tight"><Sparkles aria-hidden className="size-4" />Your models</h2>
        <p className="text-sm text-muted-foreground">Trained on your data. Call them by name like any other model; the prices are the ones on your quote, with nothing added.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {models.map((m) => (
          <Card key={m.id} data-testid="your-model">
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2"><Link className="underline" href={href(m.id)}>{m.id}</Link><Badge variant="outline" className="pilot-badge-soft"><Sparkles aria-hidden />Live</Badge></CardTitle>
              <CardDescription>{m.family ? `Based on ${m.family}. ` : ""}{m.context.toLocaleString("en-US")} tokens of context.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-1 text-sm">
              <p className="flex items-center gap-1.5"><Tag aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /><span>{price(m.fromInput)} per 1M input tokens · {price(m.fromOutput)} per 1M output tokens</span></p>
              {requests[m.id] && <p><Link className="inline-flex items-center gap-1 underline" href={`/own-models/${requests[m.id]}`}>See the request<ArrowRight aria-hidden className="size-3.5" /></Link></p>}
            </CardContent>
          </Card>
        ))}
      </div>
    </section>
  );
}
