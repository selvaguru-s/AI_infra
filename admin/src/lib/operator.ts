import "server-only";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

/**
 * The gate for every operator page: signed in AND a platform operator. No organization is needed (an operator is not a customer).
 * This only decides what to SHOW; the database functions refuse anyone else on their own (42501), so it is not the security.
 */
export async function requireOperator() {
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getClaims();
  const email = (auth?.claims?.email as string | undefined) ?? "";
  if (!auth?.claims?.sub) redirect("/login");
  const { data: isOperator } = await supabase.rpc("is_platform_admin");
  if (isOperator !== true) redirect("/not-operator");
  return { supabase, email };
}
