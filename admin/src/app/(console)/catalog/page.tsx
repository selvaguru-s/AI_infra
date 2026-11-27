import { CatalogAdminView } from "@/components/admin/catalog-admin-view";
import type { AdminCatalog, Change } from "@/lib/catalog-admin";
import { requireOperator } from "@/lib/operator";

export default async function CatalogAdminPage() {
  const { supabase } = await requireOperator();
  const [cat, hist] = await Promise.all([supabase.rpc("platform_list_catalog"), supabase.rpc("platform_list_changes", { p_limit: 50 })]);
  if (cat.error || !cat.data) throw new Error(`catalog: ${cat.error?.message ?? "no data"}`);
  // Azure only (Z6): providers served by the Azure adapter, and their offers. Old rows of removed providers stay in the database, switched off, but are not shown.
  const all = cat.data as AdminCatalog;
  // Self-hosted (vLLM) servers (F11) are listed with the providers but have no public offers: they serve customers' own models only.
  const providers = all.providers.filter((p) => p.adapter === "azure" || p.adapter === "selfhost");
  const azureIds = new Set(providers.filter((p) => p.adapter === "azure").map((p) => p.id));
  const catalog: AdminCatalog = { ...all, providers, routes: all.routes.filter((r) => azureIds.has(r.provider)) };
  return <CatalogAdminView catalog={catalog} changes={(hist.data ?? []) as Change[]} />;
}
