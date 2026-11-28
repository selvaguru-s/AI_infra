import { Sparkles } from "lucide-react";
import Link from "next/link";
import { EmptyState } from "@/components/empty-state";
import { OwnModelWizard } from "@/components/own-model-wizard";
import { Button } from "@gateway/ui/components/ui/button";
import { loadPickerModels } from "@/lib/catalog";
import { requireCap } from "@/lib/data";
import { loadTrafficByModel } from "@/lib/own-model-traffic";
import { loadBaseModels, loadTrainingDatasets } from "@/lib/own-models-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

export default async function NewOwnModelPage({ searchParams }: { searchParams: Promise<{ dataset?: string }> }) {
  const { dataset } = await searchParams;
  const ctx = await requireCap("logs.view");
  if (!ctx.project) return <div className="mx-auto max-w-5xl"><EmptyState icon={Sparkles} title="Select a project first." hint="Own models are made per project." /></div>;
  if (!can(ctx.role, "keys.manage")) return <div className="mx-auto max-w-5xl"><EmptyState icon={Sparkles} title="Only owners, admins and developers can ask for an own model." hint="You can follow the requests on the Own models page." action={<Button asChild variant="outline"><Link href="/own-models">Own models</Link></Button>} /></div>;
  const supabase = await createClient();
  const [datasets, baseModels, sources, traffic, builds, settings] = await Promise.all([
    loadTrainingDatasets(supabase, ctx.project.id), loadBaseModels(supabase), loadPickerModels(ctx.org.id), loadTrafficByModel(ctx.org.id, ctx.project.id),
    supabase.from("dataset_builds").select("id, name, status, error").eq("project_id", ctx.project.id).order("created_at", { ascending: false }).limit(3),
    supabase.from("project_training_settings").select("collect").eq("project_id", ctx.project.id).maybeSingle(),
  ]);
  const wanted = datasets.find((d) => d.id === dataset)?.id ?? "";
  return <OwnModelWizard key={wanted || "none"} initialDatasetId={wanted} projectName={ctx.project.name} datasets={datasets} baseModels={baseModels} sourceModels={sources.map((m) => m.id)} traffic={traffic}
    collecting={settings.data?.collect === true} builds={(builds.data ?? []) as { id: string; name: string; status: string; error: string | null }[]} />;
}
