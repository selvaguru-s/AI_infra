import { Sparkles } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { IntelligenceStartView } from "@/components/intelligence-start-view";
import { loadPickerModels } from "@/lib/catalog";
import { requireCap } from "@/lib/data";
import { goals, GOAL_FACTS } from "@/lib/goals";
import { readFacts } from "@/lib/readiness-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function IntelligencePage() {
  const ctx = await requireCap("logs.view");
  if (!ctx.project) return <div className="mx-auto max-w-5xl"><EmptyState icon={Sparkles} title="Select a project first." hint="The checklists follow the traffic of one project. Pick a project in the top bar." /></div>;
  const supabase = await createClient();
  const [facts, org, models] = await Promise.all([
    readFacts(supabase, ctx.org.id, ctx.project.id, new Set(GOAL_FACTS), can(ctx.role, "keys.manage")),
    supabase.from("orgs").select("retention_days").eq("id", ctx.org.id).single(),
    loadPickerModels(ctx.org.id).then((m) => m.map((x) => x.id)).catch(() => [] as string[]),
  ]);
  const judgeModel = models.includes("gpt-5-mini") ? "gpt-5-mini" : (models[0] ?? null);   // the same default the Quality form starts from, else any callable model
  return (
    <IntelligenceStartView
      projectName={ctx.project.name} orgId={ctx.org.id} goals={goals(facts)} retentionDays={org.data?.retention_days ?? 30} judgeModel={judgeModel}
      canSettings={can(ctx.role, "org.settings")} canMonitor={can(ctx.role, "keys.manage")}
    />
  );
}
