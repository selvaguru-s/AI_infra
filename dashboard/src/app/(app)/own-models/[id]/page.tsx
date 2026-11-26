import { notFound } from "next/navigation";
import { OwnModelDetailView } from "@/components/own-model-detail-view";
import { requireCap } from "@/lib/data";
import { loadRequest } from "@/lib/own-models-store";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default async function OwnModelPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCap("logs.view");
  const { id } = await params;
  if (!ctx.project || !UUID.test(id)) notFound();
  const supabase = await createClient();
  const found = await loadRequest(supabase, ctx.project.id, id);
  if (!found) notFound();
  return <OwnModelDetailView request={found.request} events={found.events} canAccept={can(ctx.role, "projects.manage")} canCancel={can(ctx.role, "keys.manage")} />;
}
