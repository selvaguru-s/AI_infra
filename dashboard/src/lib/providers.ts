import "server-only";
import { createClient } from "@/lib/supabase/server";

export type Provider = {
  id: string; display_name: string; badge: string; website: string | null; kind: "built-in" | "other"; adapter?: "azure" | null; enabled: boolean; sort: number; notes: string | null;
};

/**
 * Provider names, badges and on/off come from the `providers` table (migration 41), the single source: nothing else hard-codes them.
 * Any signed-in user can read it. If it cannot be read the names fall back to the ids, so a page never breaks over a label.
 */
export async function loadProviders(): Promise<Provider[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("providers").select("id, display_name, badge, website, kind, enabled, sort, notes").order("sort").order("id");
  if (error || !data) return [];
  return data as Provider[];
}

/** id -> display name (the id itself when the provider is not in the table). */
export const providerNames = (rows: Provider[]): Record<string, string> => Object.fromEntries(rows.map((p) => [p.id, p.display_name]));
