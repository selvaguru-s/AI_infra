import { EvalWizard, type DatasetOption, type RubricOption } from "@/components/eval-wizard";
import { requireCap } from "@/lib/data";
import { loadPickerModels } from "@/lib/catalog";
import { createClient } from "@/lib/supabase/server";

export default async function NewEvalPage({ searchParams }: { searchParams: Promise<{ dataset?: string; candidates?: string }> }) {
  const ctx = await requireCap("keys.manage");
  const supabase = await createClient();
  const [ds, rubrics] = await Promise.all([
    ctx.project ? supabase.from("datasets").select("id, name, version, size, frozen").eq("project_id", ctx.project.id).gt("size", 0).order("name").order("version", { ascending: false }) : Promise.resolve({ data: [] }),
    supabase.from("eval_rubrics").select("id, name, instructions").eq("org_id", ctx.org.id).order("name"),
  ]);
  const chatModels = (await loadPickerModels(ctx.org.id)).map((m) => m.id); // callable models only: an evaluation sends real requests
  const sp = await searchParams;
  const want = sp.dataset;
  const candidates = (sp.candidates ?? "").split(",").filter((m) => /^[a-z0-9@._:/-]{1,200}$/.test(m)).slice(0, 6);
  return <EvalWizard project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} datasets={(ds.data ?? []) as DatasetOption[]} models={chatModels} rubrics={(rubrics.data ?? []) as RubricOption[]} initialDataset={want} initialCandidates={candidates} />;
}
