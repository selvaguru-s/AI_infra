"use server";

// Every action here runs AS THE SIGNED-IN OPERATOR (publishable key + their own session): the database functions check
// is_platform_admin() themselves and answer 42501 to anyone else, so nothing in this file is trusted to keep out customers.
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { baseModelPatch, validateBaseModelForm, type BaseModelForm } from "@/lib/base-models";
import { enableProblem } from "@/lib/teacher-models";
import { ADAPTER_NAME, overrideProblem, quoteProblem, shadowProblem, toleranceProblem, type MoveTo, type QuoteForm } from "@/lib/own-models";
import {
  modelPatch, offerPatch, providerPatch, validateAliasForm, validateModelForm, validateOfferForm, validatePricePatch, validateProviderForm,
  type Change, type ModelForm, type OfferForm, type ProviderForm,
} from "@/lib/catalog-admin";

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8086";

/** Ends the operator session (only this app's cookie: a customer session on the other app is not touched). */
export async function signOut(): Promise<void> {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/login");
}

/** Database messages are written for people (e.g. "an organization must keep at least one owner"); anything odd stays generic. */
function fail(error: { message?: string; code?: string } | null, fallback: string): { ok: false; error: string } {
  const known = ["23514", "23505", "42501", "P0001", "54000", "22023"];
  const msg = error?.code && known.includes(error.code) && error.message ? error.message : fallback;
  return { ok: false, error: msg };
}

export type PlatformSettings = { markup: number; byok: number; free: number; min: number; max: number; enforce: boolean };

export async function savePlatformSettings(s: PlatformSettings): Promise<ActionResult> {
  const nums = [s.markup, s.byok, s.free, s.min, s.max];
  if (nums.some((n) => !Number.isFinite(n) || n < 0) || s.markup > 500 || s.byok > 100 || s.min <= 0 || s.max < s.min) return { ok: false, error: "Check the numbers: markup 0-500%, fee 0-100%, minimum above zero, maximum at least the minimum." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_settings", { p_markup: s.markup, p_byok: s.byok, p_free: s.free, p_min: s.min, p_max: s.max, p_enforce: s.enforce });
  if (error) return fail(error, "Could not save the settings.");
  revalidatePath("/pricing");
  revalidatePath("/prices");
  return { ok: true, message: "Saved. Gateways pick up new prices within 30 seconds." };
}

export async function saveOrgPricing(orgId: string, markup: number | null, byok: number | null, enforced: boolean): Promise<ActionResult> {
  if (!UUID.test(orgId) || [markup, byok].some((n) => n !== null && (!Number.isFinite(n) || n < 0 || n > 500))) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_org", { p_org: orgId, p_markup: markup, p_byok: byok, p_enforced: enforced });
  if (error) return fail(error, "Could not save.");
  revalidatePath("/pricing");
  return { ok: true, message: "Organization pricing saved." };
}

export async function grantCredit(orgId: string, usd: number, note: string): Promise<ActionResult> {
  if (!UUID.test(orgId) || !Number.isFinite(usd) || usd === 0 || Math.abs(usd) > 100000) return { ok: false, error: "Enter a non-zero amount (at most $100,000)." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_grant", { p_org: orgId, p_usd: usd, p_note: note.trim().slice(0, 200) });
  if (error) return fail(error, "Could not adjust the credit.");
  revalidatePath("/pricing");
  return { ok: true, message: `${usd > 0 ? "Added" : "Removed"} $${Math.abs(usd).toFixed(2)}.` };
}

const SCORE_TASKS = ["general", "tool_use", "vision", "extraction", "classification", "code", "creative", "qa", "reasoning", "rewriting", "summarization", "translation", "other"];
/** Platform admin: set our baseline quality (0..1) of a model for a task. Saving marks it verified and moves every organization's blend. */
export async function saveModelScore(model: string, task: string, quality: number, note: string): Promise<ActionResult> {
  if (!/^[a-z0-9][a-z0-9._/-]{0,99}$/.test(model) || !SCORE_TASKS.includes(task)) return { ok: false, error: "Invalid request." };
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) return { ok: false, error: "Quality is a number between 0 and 1." };
  if (note.length > 300) return { ok: false, error: "The note is at most 300 characters." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_score", { p_model: model, p_task: task, p_quality: quality, p_verified: true, p_note: note });
  if (error) return fail(error, "Could not save the score.");
  revalidatePath("/pricing");
  return { ok: true, message: "Score saved and marked as verified." };
}

// ---------------------------------------------------------------- platform admin: catalog (providers and provider offers)

const ADMIN_PATHS = ["/catalog", "/pricing", "/prices"];
const revalidateCatalog = () => ADMIN_PATHS.forEach((p) => revalidatePath(p));
const LIVE = "Saved. Gateways pick it up within about a minute.";

/** Create or change a provider (platform admins only: the database function checks the role as the signed-in user). */
export async function saveProvider(isNew: boolean, form: ProviderForm): Promise<ActionResult> {
  const bad = validateProviderForm(form, isNew);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_provider", { p_id: form.id.trim(), p_data: providerPatch(form, isNew) });
  if (error) return fail(error, "Could not save the provider.");
  revalidateCatalog();
  return { ok: true, message: LIVE };
}

/** Switch a provider on or off without touching its other fields. */
export async function setProviderEnabled(id: string, enabled: boolean): Promise<ActionResult> {
  if (!/^[a-z0-9_-]{1,40}$/.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_provider", { p_id: id, p_data: { enabled } });
  if (error) return fail(error, "Could not change the provider.");
  revalidateCatalog();
  return { ok: true, message: enabled ? "Provider switched on. Gateways pick it up within about a minute." : "Provider switched off. Its offers stop being served within about a minute." };
}

/** Add an offer (routeId null) or change one offer by its id. */
export async function saveOffer(routeId: string | null, form: OfferForm): Promise<ActionResult> {
  if (routeId !== null && !UUID.test(routeId)) return { ok: false, error: "Invalid request." };
  const bad = validateOfferForm(form, routeId === null);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_route", { p_route: routeId, p_data: offerPatch(form, routeId === null) });
  if (error) return fail(error, "Could not save the offer.");
  revalidateCatalog();
  return { ok: true, message: LIVE };
}

export type PriceItem = { id: string; patch: Record<string, unknown> };
export type PriceResult = { id: string; ok: boolean; error?: string };
export type SavePricesResult = { ok: true; message: string; results: PriceResult[] } | { ok: false; error: string };
const MAX_PRICE_ROWS = 200;

/**
 * The price sheet: saves many offers, each with the existing platform_save_route (only the changed fields; the database checks the role and the ranges
 * again and audits every changed route). Not atomic on purpose: each row answers for itself, and the rows that failed stay changed in the sheet.
 */
export async function savePrices(items: PriceItem[]): Promise<SavePricesResult> {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: "There is nothing to save." };
  if (items.length > MAX_PRICE_ROWS) return { ok: false, error: `Save at most ${MAX_PRICE_ROWS} rows at a time.` };
  for (const it of items) {
    if (!it || typeof it.id !== "string" || !UUID.test(it.id)) return { ok: false, error: "Invalid request." };
    const bad = validatePricePatch(it.patch);
    if (bad) return { ok: false, error: bad };
  }
  const supabase = await createClient();
  const results: PriceResult[] = [];
  for (let i = 0; i < items.length; i += 5) { // five at a time
    const part = await Promise.all(items.slice(i, i + 5).map(async (it): Promise<PriceResult> => {
      const { error } = await supabase.rpc("platform_save_route", { p_route: it.id, p_data: it.patch });
      return error ? { id: it.id, ok: false, error: fail(error, "Could not save this row.").error } : { id: it.id, ok: true };
    }));
    results.push(...part);
  }
  revalidateCatalog();
  const ok = results.filter((r) => r.ok).length;
  const failed = results.length - ok;
  return { ok: true, results, message: failed === 0 ? `Saved ${ok} ${ok === 1 ? "row" : "rows"}. Gateways pick the prices up within about a minute.` : `Saved ${ok} of ${results.length} rows. ${failed} could not be saved and stay changed below.` };
}

/** Switch one offer on or off. */
export async function setOfferEnabled(routeId: string, enabled: boolean): Promise<ActionResult> {
  if (!UUID.test(routeId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_route", { p_route: routeId, p_data: { enabled } });
  if (error) return fail(error, "Could not change the offer.");
  revalidateCatalog();
  return { ok: true, message: enabled ? "Offer switched on. Gateways pick it up within about a minute." : "Offer switched off. It stops being served within about a minute." };
}

/** Set the failover order of one model's offers: the first id is tried first. Every offer of the model must be listed exactly once. */
export async function reorderOffers(model: string, routeIds: string[]): Promise<ActionResult> {
  if (!/^[a-z0-9][a-z0-9._-]{0,98}$/.test(model) || routeIds.length === 0 || routeIds.length > 50 || !routeIds.every((i) => UUID.test(i))) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_reorder_routes", { p_model: model, p_route_ids: routeIds });
  if (error) return fail(error, "Could not change the order.");
  revalidateCatalog();
  return { ok: true, message: "Order saved. Gateways pick it up within about a minute." };
}

/** Create or change a model (platform admins only). The name is the key and never changes. */
export async function saveModel(isNew: boolean, form: ModelForm): Promise<ActionResult> {
  const bad = validateModelForm(form, isNew);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_model", { p_name: form.name.trim(), p_data: modelPatch(form) });
  if (error) return fail(error, "Could not save the model.");
  revalidateCatalog();
  return { ok: true, message: LIVE };
}

/** Switch a whole model on or off (its offers stay as they are). */
export async function setModelEnabled(name: string, enabled: boolean): Promise<ActionResult> {
  if (!/^[a-z0-9][a-z0-9._-]{0,98}$/.test(name)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_model", { p_name: name, p_data: { enabled } });
  if (error) return fail(error, "Could not change the model.");
  revalidateCatalog();
  return { ok: true, message: enabled ? "Model switched on. Gateways pick it up within about a minute." : "Model switched off. Customers can no longer use it within about a minute." };
}

/** Add an alias, point it at another model, or switch it on or off. */
export async function saveAlias(isNew: boolean, alias: string, model: string, enabled: boolean): Promise<ActionResult> {
  const bad = validateAliasForm(alias, model, isNew);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_alias", { p_alias: alias.trim(), p_model: model, p_enabled: enabled });
  if (error) return fail(error, "Could not save the alias.");
  revalidateCatalog();
  return { ok: true, message: LIVE };
}

/** Undo one change from the history. The database refuses (with a plain message) when the row was changed again afterwards. */
export async function undoChange(id: number): Promise<ActionResult> {
  if (!Number.isInteger(id) || id < 1) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_undo_change", { p_id: id });
  if (error) return fail(error, "Could not undo that change.");
  revalidateCatalog();
  return { ok: true, message: "Undone. Gateways pick it up within about a minute." };
}

/** The next page of the history (older than `before`). Platform admins only: the database function checks it. */
export async function listChanges(before: number): Promise<{ ok: true; changes: Change[] } | { ok: false; error: string }> {
  if (!Number.isInteger(before) || before < 1) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_list_changes", { p_limit: 50, p_before: before });
  if (error) return fail(error, "Could not load the history.");
  return { ok: true, changes: (data ?? []) as Change[] };
}

// ---------------------------------------------------------------- tunable base models (Phase 5, F7)

/** Create (id null) or change a base model. The database checks the role (42501 for anyone else) and every value again. */
export async function saveBaseModel(id: string | null, form: BaseModelForm): Promise<ActionResult> {
  if (id !== null && !UUID.test(id)) return { ok: false, error: "Invalid request." };
  const problem = validateBaseModelForm(form);
  if (problem) return { ok: false, error: problem };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_base_model", { p_id: id, p_data: baseModelPatch(form) });
  if (error) return fail(error, "Could not save the model.");
  revalidatePath("/base-models");
  return { ok: true, message: id ? "Saved." : "Added. It is switched off until you confirm its licence and switch it on." };
}

/** Switch a base model on or off for customers. Switching ON needs a confirmed licence (the database says so in plain words). */
export async function setBaseModelEnabled(id: string, enabled: boolean): Promise<ActionResult> {
  if (!UUID.test(id) || typeof enabled !== "boolean") return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_base_model", { p_id: id, p_data: { enabled } });
  if (error) return fail(error, "Could not change the model.");
  revalidatePath("/base-models");
  return { ok: true, message: enabled ? "Switched on: customers can pick it now." : "Switched off: customers no longer see it. Requests already made are not affected." };
}

/** Send (or replace) the price of an own-model request. Nothing is charged until the customer accepts. */
export async function quoteOwnModel(id: string, form: QuoteForm): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const q = quoteProblem(form);
  if (!q.ok) return q;
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_own_model_quote", { p_request: id, p_train: q.train, p_input: q.input, p_output: q.output, p_note: q.note });
  if (error) return fail(error, "Could not send the price.");
  revalidatePath("/own-models");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "Price sent. The customer sees it now and nothing is charged until they accept." };
}

/** Decline, start training or mark as failed. A decline or failure after the customer paid refunds the whole price (the database does it). */
export async function moveOwnModel(id: string, to: MoveTo, note: string): Promise<ActionResult> {
  if (!UUID.test(id) || !["rejected", "training", "failed", "live", "retired"].includes(to) || note.length > 1000) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_own_model_move", { p_request: id, p_to: to, p_note: note.trim() || null });
  if (error) return fail(error, "Could not change the request.");
  revalidatePath("/own-models");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: to === "live" ? "The model is live: the customer can call it now." : to === "retired" ? "Retired: the model is switched off." : to === "training" ? "Training started." : to === "rejected" ? "Declined. If the customer had paid, the price was refunded." : "Marked as failed. If the customer had paid, the price was refunded." };
}

/** Deliver a trained model: creates the customer's private model and its route on the chosen self-hosted server at the quoted prices. The model stays
 *  switched off until it goes live. The database checks everything again (operators only, status, server, name). */
export async function deliverOwnModel(id: string, provider: string, adapter: string, note: string, judge: string): Promise<ActionResult> {
  if (!UUID.test(id) || !/^[a-z0-9_-]{1,40}$/.test(provider) || !ADAPTER_NAME.test(adapter.trim()) || note.length > 1000 || !/^[a-z0-9][a-z0-9._/-]{0,99}$/.test(judge || "a")) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_deliver_own_model", { p_request: id, p_provider: provider, p_adapter: adapter.trim(), p_note: note.trim() || null, p_judge: judge || null });
  if (error) return fail(error, "Could not deliver the model.");
  revalidatePath("/own-models");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "Delivered. The quality check is running; the model goes live when it passed (or you release it by hand)." };
}

/** Release a model whose quality check did not pass (or never ran) with a written reason; the reason is kept in the audit log. */
export async function overrideOwnModelGate(id: string, reason: string): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const bad = overrideProblem(reason);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_override_own_model_gate", { p_request: id, p_reason: reason.trim() });
  if (error) return fail(error, "Could not override the check.");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "The check is overridden. You can go live now." };
}

/** Start the quality check again (after it errored or failed). */
export async function rerunOwnModelGate(id: string): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_rerun_own_model_gate", { p_request: id });
  if (error) return fail(error, "Could not start the check again.");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "The check runs again. It is charged to the customer's credit like the first one." };
}

/** How far below the model it replaces the new model may score (typed as 0.05, stored as -0.05). */
export async function setOwnModelTolerance(id: string, typed: string): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const t = toleranceProblem(typed);
  if (!t.ok) return t;
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_own_model_tolerance", { p_request: id, p_tolerance: t.value });
  if (error) return fail(error, "Could not change the allowed difference.");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: "Saved." };
}

/** Offer a public model to customers as a teacher for rewriting weak answers (or stop offering it). Switching on needs the operator's confirmation that the provider's terms allow it. */
export async function setTeacherModel(model: string, enabled: boolean, termsChecked: boolean): Promise<ActionResult> {
  if (!/^[a-z0-9][a-z0-9._/-]{0,99}$/.test(model) || typeof enabled !== "boolean") return { ok: false, error: "Invalid request." };
  if (enabled) { const bad = enableProblem(termsChecked); if (bad) return { ok: false, error: bad }; }
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_teacher_model", { p_model: model, p_enabled: enabled, p_terms_checked: termsChecked });
  if (error) return fail(error, "Could not change the model.");
  revalidatePath("/base-models");
  return { ok: true, message: enabled ? `${model} is offered to customers as a teacher now.` : `${model} is no longer offered as a teacher. Builds already queued with it will still run.` };
}

/** Switch the shadow test of an own model on or off and set how much of the collected traffic it replays (percent) and the daily cap. */
export async function setOwnModelShadow(id: string, enabled: boolean, ratePct: string, cap: string): Promise<ActionResult> {
  if (!UUID.test(id) || typeof enabled !== "boolean") return { ok: false, error: "Invalid request." };
  const p = shadowProblem(ratePct, cap);
  if (!p.ok) return p;
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_own_model_shadow", { p_request: id, p_enabled: enabled, p_rate: p.rate, p_cap: p.cap });
  if (error) return fail(error, "Could not save the shadow test settings.");
  revalidatePath(`/own-models/${id}`);
  return { ok: true, message: enabled ? "Saved. The replays are charged to the customer's credit, up to the daily cap." : "The shadow test is switched off." };
}

/** Stop the rollout of a live own model (an incident): every rule that sends requests to it is deleted and the trial is closed. Back to the replaced model within a cache refresh (about a minute). */
export async function stopOwnModelRollout(id: string, note: string): Promise<ActionResult> {
  if (!UUID.test(id) || typeof note !== "string" || note.length > 300) return { ok: false, error: "The note is at most 300 characters." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_stop_own_model_rollout", { p_request: id, p_note: note.trim() || null });
  if (error) return fail(error, "Could not stop the rollout.");
  revalidatePath(`/own-models/${id}`);
  const n = Number((data as { rules_removed?: number } | null)?.rules_removed ?? 0);
  return { ok: true, message: n > 0 ? `Stopped. ${n} rule${n === 1 ? "" : "s"} removed; requests go back to the replaced model within about a minute.` : "Nothing was sending requests to this model." };
}
