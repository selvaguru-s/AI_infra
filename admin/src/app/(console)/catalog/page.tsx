import { CatalogAdminView } from "@/components/admin/catalog-admin-view";
import type { AdminCatalog, Change } from "@/lib/catalog-admin";
import { requireOperator } from "@/lib/operator";

export default async function CatalogAdminPage() {
  const { supabase } = await requireOperator();
  const [cat, hist] = await Promise.all([supabase.rpc("platform_list_catalog"), supabase.rpc("platform_list_changes", { p_limit: 50 })]);
  if (cat.error || !cat.data) throw new Error(`catalog: ${cat.error?.message ?? "no data"}`);
  return <CatalogAdminView catalog={cat.data as AdminCatalog} changes={(hist.data ?? []) as Change[]} />;
}
