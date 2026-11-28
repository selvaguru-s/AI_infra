import { AdvisorView } from "@/components/advisor-view";
import { requireCap } from "@/lib/data";
import { loadReadiness } from "@/lib/readiness-store";
import { loadAdvisor } from "@/lib/advisor";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";
import type { Card } from "@/lib/advisor-math";
import { loadSuggestionStatus, loadTrials, type SuggestionStatus, type TrialView } from "@/lib/trials";

export default async function AdvisorPage() {
  const ctx = await requireCap("logs.view");
  let cards: Card[] | null = null;
  let error: string | null = null;
  let trials: TrialView[] = [];
  let statuses: SuggestionStatus[] = [];
  if (ctx.project) {
    try {
      cards = (await loadAdvisor(await createClient(), ctx.org.id, ctx.project.id)).cards;
    } catch {
      error = "The analytics store or the model scores are not reachable right now. Try again in a moment.";
    }
    const supabase = await createClient();
    [trials, statuses] = await Promise.all([loadTrials(supabase, ctx.org.id, ctx.project.id).catch(() => []), loadSuggestionStatus(supabase, ctx.org.id, ctx.project.id)]);
  }
  const readiness = await loadReadiness(await createClient(), ctx.org.id, ctx.project?.id ?? null, "advisor", can(ctx.role, "keys.manage"));
  return <AdvisorView project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} cards={cards} error={error} canApply={can(ctx.role, "keys.manage")} trials={trials} statuses={statuses} readiness={readiness} />;
}
