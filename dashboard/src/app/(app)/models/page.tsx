import { ModelsView, type ModelRow } from "@/components/models-view";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

export default async function ModelsPage() {
  await requireCap("projects.view");
  const supabase = await createClient();
  const { data } = await supabase.from("models").select("public_name, display_name, family, capabilities, context_length, max_output_tokens").order("family").order("public_name");
  return <ModelsView models={(data ?? []) as ModelRow[]} />;
}
