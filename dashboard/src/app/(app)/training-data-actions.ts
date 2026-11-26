"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { can } from "@/lib/roles";
import { REQUEST_ID } from "@/lib/training-samples";
import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "./actions";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8086";

/**
 * Delete one collected sample, or every sample of the current project (requestId = null). The dashboard cannot write to ClickHouse, so
 * the gateway does it after checking, with the caller's own session token, that they are an owner or admin of the org.
 */
async function deleteViaGateway(requestId: string | null): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  if (!ctx.project || !can(ctx.role, "projects.manage")) return { ok: false, error: "Select a project first (owners and admins only)." };
  if (requestId !== null && !REQUEST_ID.test(requestId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/admin/v1/training/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ org_id: ctx.org.id, project_id: ctx.project.id, ...(requestId ? { request_id: requestId } : {}) }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now. Nothing was deleted." };
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) return { ok: false, error: body?.error?.message ?? "Nothing was deleted. Try again." };
  revalidatePath("/training");
  return { ok: true, message: requestId ? "Sample deleted." : "All training samples of this project were deleted." };
}

export async function deleteTrainingSample(requestId: string): Promise<ActionResult> {
  return deleteViaGateway(requestId);
}

export async function deleteAllTrainingSamples(): Promise<ActionResult> {
  return deleteViaGateway(null);
}
