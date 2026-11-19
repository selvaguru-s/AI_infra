import { notFound } from "next/navigation";
import { CatalogAdminView } from "@/components/admin/catalog-admin-view";
import { requireCap } from "@/lib/data";
import type { AdminCatalog } from "@/lib/catalog-admin";
import { createClient } from "@/lib/supabase/server";

export default async function CatalogAdminPage() {
  await requireCap("members.view");
  const supabase = await createClient();
  const { data: isAdmin } = await supabase.rpc("is_platform_admin");
  if (isAdmin !== true) notFound(); // not a platform operator: the page does not exist for you
  const { data, error } = await supabase.rpc("platform_list_catalog");
  if (error || !data) throw new Error(`catalog: ${error?.message ?? "no data"}`);
  return <CatalogAdminView catalog={data as AdminCatalog} />;
}
