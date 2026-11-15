import { PlaygroundView, type ModelOption } from "@/components/playground-view";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

export default async function PlaygroundPage() {
  const ctx = await requireCap("keys.manage");
  const supabase = await createClient();
  const { data } = await supabase.from("models").select("public_name, display_name, family").eq("capabilities->>chat", "true").order("family").order("public_name");
  return <PlaygroundView orgId={ctx.org.id} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} models={(data ?? []) as ModelOption[]} />;
}
