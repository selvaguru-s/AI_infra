import { SettingsView } from "@/components/settings-view";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";

export default async function SettingsPage() {
  const ctx = await requireCap("org.settings");
  const supabase = await createClient();
  const { data } = await supabase.from("orgs").select("store_bodies, retention_days").eq("id", ctx.org.id).single();
  return <SettingsView orgId={ctx.org.id} orgName={ctx.org.name} storeBodies={!!data?.store_bodies} retentionDays={data?.retention_days ?? 30} />;
}
