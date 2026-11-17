"use server";

// Module 3.10b: quality monitor configuration. The org and project come from the verified session; RLS and the migration-30 guards
// (column privileges: tenants set the configuration, the worker owns the run state) re-check every write.

import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { validateMonitor, type MonitorInput } from "@/lib/quality-math";
import { can } from "@/lib/roles";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type QualityResult = { ok: true; message: string; id?: string } | { ok: false; error: string };

async function writer() {
  const ctx = await requireCap("logs.view");
  if (!can(ctx.role, "keys.manage")) return { ok: false, error: "Only owners, admins and developers can change monitors." } as const;
  if (!ctx.project) return { ok: false, error: "Select a project first." } as const;
  return { ok: true, ctx, project: ctx.project } as const;
}

function dbError(message: string | undefined): string {
  if (message?.includes("at most 5 monitors")) return "A project can have at most 5 monitors. Remove one first.";
  return "Could not save the monitor. Check the values and try again.";
}

export async function saveMonitor(id: string | null, input: MonitorInput): Promise<QualityResult> {
  const w = await writer();
  if (!w.ok) return w;
  const v = validateMonitor(input);
  if (!v.ok) return v;
  const supabase = await createClient();
  if (id) {
    if (!UUID.test(id)) return { ok: false, error: "Unknown monitor." };
    const { data, error } = await supabase.from("quality_monitors").update(v.row).eq("id", id).eq("org_id", w.ctx.org.id).select("id");
    if (error || !data?.length) return { ok: false, error: dbError(error?.message) };
    revalidatePath("/quality");
    return { ok: true, message: "Monitor saved.", id };
  }
  const { data, error } = await supabase.from("quality_monitors").insert({ ...v.row, org_id: w.ctx.org.id, project_id: w.project.id }).select("id").single();
  if (error || !data) return { ok: false, error: dbError(error?.message) };
  revalidatePath("/quality");
  return { ok: true, message: "Monitor created. It checks requests that arrive from now on.", id: data.id };
}

export async function setMonitorEnabled(id: string, enabled: boolean): Promise<QualityResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(id)) return { ok: false, error: "Unknown monitor." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("quality_monitors").update({ enabled }).eq("id", id).eq("org_id", w.ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not change the monitor." };
  revalidatePath("/quality");
  return { ok: true, message: enabled ? "Monitor resumed." : "Monitor paused." };
}

export async function deleteMonitor(id: string): Promise<QualityResult> {
  const w = await writer();
  if (!w.ok) return w;
  if (!UUID.test(id)) return { ok: false, error: "Unknown monitor." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("quality_monitors").delete().eq("id", id).eq("org_id", w.ctx.org.id).select("id");
  if (error || !data?.length) return { ok: false, error: "Could not delete the monitor." };
  revalidatePath("/quality");
  return { ok: true, message: "Monitor deleted. Scores it already recorded stay in the charts." };
}
