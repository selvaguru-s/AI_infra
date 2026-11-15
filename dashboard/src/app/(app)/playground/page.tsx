import { PlaygroundView, type ModelOption } from "@/components/playground-view";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

export default async function PlaygroundPage({ searchParams }: { searchParams: Promise<{ model?: string }> }) {
  const ctx = await requireCap("keys.manage");
  const supabase = await createClient();
  const { data } = await supabase.from("models").select("public_name, display_name, family").eq("capabilities->>chat", "true").order("family").order("public_name");
  const wanted = (await searchParams).model; // e.g. from a model page: "Try in Playground"
  return <PlaygroundView initialModel={typeof wanted === "string" ? wanted : undefined} orgId={ctx.org.id} project={ctx.project ? { id: ctx.project.id, name: ctx.project.name } : null} models={(data ?? []) as ModelOption[]} />;
}
