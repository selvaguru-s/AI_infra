import { Sparkles } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { PublicDatasetsView } from "@/components/public-datasets-view";
import { requireCap } from "@/lib/data";
import { BROWSE_USE_CASE, cleanSearch, cleanSort, useCaseToQuery } from "@/lib/public-datasets";
import { loadSuggestSwitch, searchHub, suggestFromTraffic } from "@/lib/public-datasets-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function PublicDatasetsPage({ searchParams }: { searchParams: Promise<{ q?: string; uc?: string; sort?: string }> }) {
  const ctx = await requireCap("logs.view");
  if (!ctx.project) return <div className="mx-auto max-w-5xl"><EmptyState icon={Sparkles} title="Select a project first." hint="Own models are made per project." /></div>;
  const sp = await searchParams;
  const q = cleanSearch(sp.q);
  const sort = cleanSort(sp.sort);
  const typedUc = sp.uc && useCaseToQuery(sp.uc) ? sp.uc : "";
  const browsing = !q && !typedUc;                       // nothing asked yet: show the popular chat and instruction datasets, like a shop front
  const uc = browsing ? BROWSE_USE_CASE : typedUc;
  const supabase = await createClient();
  const on = await loadSuggestSwitch(supabase, ctx.project.id);
  const uq = uc ? useCaseToQuery(uc) : null;
  const [results, traffic] = await Promise.all([
    searchHub({ search: [q, uq?.search].filter(Boolean).join(" "), filter: uq?.filter, sort }),
    on ? suggestFromTraffic(ctx.org.id, ctx.project.id) : Promise.resolve(null),
  ]);
  return <PublicDatasetsView projectName={ctx.project.name} q={q} uc={uc} sort={sort} browsing={browsing} results={results} suggestOn={on} canChange={can(ctx.role, "projects.manage")} traffic={traffic} />;
}
