import { notFound } from "next/navigation";
import { CatalogAdminView } from "@/components/admin/catalog-admin-view";
import { requireCap } from "@/lib/data";
import type { AdminCatalog, Change } from "@/lib/catalog-admin";
import { createClient } from "@/lib/supabase/server";

export default async function CatalogAdminPage() {
  await requireCap("members.view");
  const supabase = await createClient();
  const { data: isAdmin } = await supabase.rpc("is_platform_admin");
  if (isAdmin !== true) notFound(); // not a platform operator: the page does not exist for you
  const [cat, hist] = await Promise.all([supabase.rpc("platform_list_catalog"), supabase.rpc("platform_list_changes", { p_limit: 50 })]);
  if (cat.error || !cat.data) throw new Error(`catalog: ${cat.error?.message ?? "no data"}`);
  return <CatalogAdminView catalog={cat.data as AdminCatalog} changes={(hist.data ?? []) as Change[]} />;
}
