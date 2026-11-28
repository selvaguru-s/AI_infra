import Link from "next/link";
import { Sparkles } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Badge } from "@gateway/ui/components/ui/badge";
import { Button } from "@gateway/ui/components/ui/button";
import { PageHeader } from "@gateway/ui/components/page-header";
import { requireCap } from "@/lib/data";
import { STATUS_WORD, titleOf } from "@/lib/own-models";
import { listRequests } from "@/lib/own-models-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function OwnModelsPage() {
  const ctx = await requireCap("logs.view");
  if (!ctx.project) return <div className="mx-auto max-w-5xl"><EmptyState icon={Sparkles} title="Select a project first." hint="Own models are made per project. Pick a project in the top bar." /></div>;
  const supabase = await createClient();
  const requests = await listRequests(supabase, ctx.project.id);
  const canAsk = can(ctx.role, "keys.manage");
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <PageHeader title="Own models" description={`Project: ${ctx.project.name} · a model trained on your own traffic, served like any other model`}
        actions={<>{<Button variant="outline" asChild><Link href="/own-models/public-datasets">Public datasets</Link></Button>}{canAsk && <Button asChild><Link href="/own-models/new">Ask for an own model</Link></Button>}</>} />
      {requests.length === 0 ? (
        <EmptyState icon={Sparkles} title="No requests yet."
          hint="Collect traffic, build a training dataset on the Training data page, then ask for a model trained on it. We send you a price first; nothing starts until you accept."
          action={canAsk ? <Button asChild variant="outline"><Link href="/own-models/new">Ask for an own model</Link></Button> : undefined} />
      ) : (
        <ul className="flex flex-col divide-y rounded-xl border" data-testid="own-model-list">
          {requests.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-4 text-sm" data-testid="own-model-row">
              <Link href={`/own-models/${r.id}`} className="min-w-0 flex-1 font-medium underline-offset-4 hover:underline">{titleOf(r)}</Link>
              <Badge variant="outline" data-status={r.status}>{STATUS_WORD[r.status]}</Badge>
              <span className="text-muted-foreground">{r.base_model_label} · replaces {r.source_model} · {r.train_examples.toLocaleString("en-US")} examples</span>
              <time className="text-muted-foreground" dateTime={r.created_at}>{r.created_at.slice(0, 10)}</time>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
