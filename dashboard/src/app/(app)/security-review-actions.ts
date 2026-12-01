"use server";
import { revalidatePath } from "next/cache";
import { requireCap } from "@/lib/data";
import { createClient } from "@/lib/supabase/server";
import { REPORTABLE, type FindingKey, type Verdict } from "@/lib/security-review";
import { readFinding, readRequestProject } from "@/lib/security-review-store";
import type { ActionResult } from "./actions";

/**
 * Phase 4 G16: say whether a finding was right. The finding is read again from ClickHouse on the server (with this organization's id), so the score, the source
 * and the project in the label are what the gateway recorded, never what the browser sent. Only owners and admins (the database checks too). No request text is
 * read or stored. Returns the new label id.
 */
export async function reviewFinding(key: FindingKey, verdict: Verdict, note: string): Promise<ActionResult & { id?: string }> {
  const ctx = await requireCap("org.settings");
  if (verdict !== "confirmed" && verdict !== "false_positive") return { ok: false, error: "Choose correct or false alarm." };
  if (!key || typeof key.requestId !== "string" || key.requestId.length > 80 || typeof key.guardrail !== "string" || typeof key.finding !== "string" || typeof key.stage !== "string") return { ok: false, error: "Invalid request." };
  if (note.length > 500) return { ok: false, error: "The note is too long (500 characters at most)." };
  let found = null;
  try { found = await readFinding(ctx.org.id, key); } catch { return { ok: false, error: "The finding could not be checked right now. Try again in a moment." }; }
  if (!found) return { ok: false, error: "That finding was not found in this organization." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("save_security_label", {
    p_org: ctx.org.id, p_project: found.project_id || null, p_request_id: key.requestId, p_guardrail: key.guardrail, p_found: key.finding, p_source: found.source, p_stage: key.stage,
    p_action: found.action, p_score: found.source === "model" ? found.score : null, p_verdict: verdict, p_note: note.trim(),
  });
  if (error) return { ok: false, error: labelError(error) };
  revalidatePath("/security/review");
  return { ok: true, message: verdict === "confirmed" ? "Marked correct." : "Marked as a false alarm.", id: data as string };
}

/** Report something a guardrail should have caught and did not, by request id. The request must belong to this organization (last 30 days). */
export async function reportMissed(requestId: string, guardrail: string, note: string): Promise<ActionResult> {
  const ctx = await requireCap("org.settings");
  const id = requestId.trim();
  if (id.length < 1 || id.length > 80) return { ok: false, error: "Give the request id (from the Logs page)." };
  if (!(REPORTABLE as readonly string[]).includes(guardrail)) return { ok: false, error: "Choose which guardrail should have caught it." };
  if (note.length > 500) return { ok: false, error: "The note is too long (500 characters at most)." };
  let project: string | null = null;
  try { project = await readRequestProject(ctx.org.id, id); } catch { return { ok: false, error: "The request could not be checked right now. Try again in a moment." }; }
  if (!project) return { ok: false, error: "We could not find that request in the last 30 days of this organization." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("save_security_label", {
    p_org: ctx.org.id, p_project: project, p_request_id: id, p_guardrail: guardrail, p_found: "", p_source: "", p_stage: "in", p_action: "", p_score: null, p_verdict: "false_negative", p_note: note.trim(),
  });
  if (error) return { ok: false, error: labelError(error) };
  revalidatePath("/security/review");
  return { ok: true, message: "Reported as missed." };
}

/** Take a label back. */
export async function removeLabel(id: string): Promise<ActionResult> {
  await requireCap("org.settings");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("delete_security_label", { p_id: id });
  if (error) return { ok: false, error: error.code === "42501" ? "Only owners and admins can change this." : "Could not remove the label. Try again." };
  revalidatePath("/security/review");
  return { ok: true, message: "Label removed." };
}

function labelError(error: { code?: string; message?: string }): string {
  if (error.code === "42501") return "Only owners and admins can review findings.";
  if (error.code === "22023") return error.message || "That label is not allowed.";
  return "Could not save the label. Try again.";
}

