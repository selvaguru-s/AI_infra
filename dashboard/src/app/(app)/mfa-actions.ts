"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

/** Phase 4 P3a: require two-factor login for everyone in the organization. The database checks owner + 2FA-verified session. */
export async function setRequireMfa(orgId: string, on: boolean): Promise<ActionResult> {
  if (!UUID.test(orgId) || typeof on !== "boolean") return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_org_require_mfa", { p_org: orgId, p_on: on });
  if (error) return { ok: false, error: error.code === "42501" && error.message ? error.message : "Could not change the setting. Try again." };
  revalidatePath("/settings");
  return { ok: true, message: on ? "Two-factor login is now required. Members without it are asked to set it up when they next open the dashboard." : "Two-factor login is no longer required." };
}
