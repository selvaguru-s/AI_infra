"use server";

import { createHmac, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { ORG_COOKIE, PROJECT_COOKIE, requireCap } from "@/lib/data";
import { logDetail, traceSpans, type LogDetail, type SpanRow } from "@/lib/logs";
import { can, isRole } from "@/lib/roles";
import type { CatalogReport } from "@/lib/catalog-check";
import {
  modelPatch, offerPatch, providerPatch, validateAliasForm, validateModelForm, validateOfferForm, validateProviderForm,
  type Change, type ModelForm, type OfferForm, type ProviderForm,
} from "@/lib/catalog-admin";

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

const COOKIE_OPTS = { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 365 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Database messages are written for people (e.g. "an organization must keep at least one owner"); anything odd stays generic. */
function fail(error: { message?: string; code?: string } | null, fallback: string): { ok: false; error: string } {
  const known = ["23514", "23505", "42501", "P0001", "54000", "22023"];
  const msg = error?.code && known.includes(error.code) && error.message ? error.message : fallback;
  return { ok: false, error: msg };
}

export async function switchOrg(orgId: string): Promise<void> {
  if (!UUID.test(orgId)) return;
  const jar = await cookies();
  jar.set(ORG_COOKIE, orgId, COOKIE_OPTS);
  jar.delete(PROJECT_COOKIE);
  revalidatePath("/", "layout");
}

export async function switchProject(projectId: string): Promise<void> {
  if (!UUID.test(projectId)) return;
  (await cookies()).set(PROJECT_COOKIE, projectId, COOKIE_OPTS);
  revalidatePath("/", "layout");
}

export async function createOrg(name: string): Promise<ActionResult> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("create_org", { p_name: name });
  if (error || !data) return fail(error, "Could not create the organization.");
  const jar = await cookies();
  jar.set(ORG_COOKIE, data as string, COOKIE_OPTS);
  jar.delete(PROJECT_COOKIE);
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function createProject(orgId: string, name: string, environment: string): Promise<ActionResult> {
  const clean = name.trim();
  if (!UUID.test(orgId) || clean.length < 1 || clean.length > 120) return { ok: false, error: "Enter a project name (1-120 characters)." };
  if (!["prod", "staging", "dev"].includes(environment)) return { ok: false, error: "Unknown environment." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("projects").insert({ org_id: orgId, name: clean, environment }).select("id").single();
  if (error) return fail(error, "Could not create the project. Only owners and admins can.");
  (await cookies()).set(PROJECT_COOKIE, data.id, COOKIE_OPTS);
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function inviteMember(orgId: string, email: string, role: string): Promise<ActionResult> {
  if (!UUID.test(orgId) || !isRole(role)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("create_org_invite", { p_org: orgId, p_email: email, p_role: role });
  if (error) return fail(error, "Could not create the invite.");
  revalidatePath("/members");
  return { ok: true, message: `Invite saved. ${email.trim().toLowerCase()} joins as ${role} when they sign in (or sign up) with that email.` };
}

export async function revokeInvite(inviteId: string): Promise<ActionResult> {
  if (!UUID.test(inviteId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("revoke_org_invite", { p_invite: inviteId });
  if (error) return fail(error, "Could not revoke the invite.");
  revalidatePath("/members");
  return { ok: true };
}

export async function changeRole(orgId: string, userId: string, role: string): Promise<ActionResult> {
  if (!UUID.test(orgId) || !UUID.test(userId) || !isRole(role)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  // .select() makes a policy-blocked update visible: PostgREST returns 0 rows instead of an error
  const { data, error } = await supabase.from("org_members").update({ role }).eq("org_id", orgId).eq("user_id", userId).select("user_id");
  if (error) return fail(error, "Could not change the role.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to change this member's role." };
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function removeMember(orgId: string, userId: string): Promise<ActionResult> {
  if (!UUID.test(orgId) || !UUID.test(userId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("org_members").delete().eq("org_id", orgId).eq("user_id", userId).select("user_id");
  if (error) return fail(error, "Could not remove the member.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to remove this member." };
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function signOut(): Promise<void> {
  const supabase = await createClient();
  await supabase.auth.signOut();
  const jar = await cookies();
  jar.delete(ORG_COOKIE);
  jar.delete(PROJECT_COOKIE);
  redirect("/login");
}

// ---------------------------------------------------------------- API keys (module 1.20)

export type KeySettingsInput = {
  name: string;
  monthlyBudgetUsd: string;
  dailyBudgetUsd: string;
  rpm: string;
  tpm: string;
  allowedModels: string[];
  ipAllowlist: string; // comma/newline separated
  tags: string; // key=value, comma/newline separated
  expiresAt: string; // yyyy-mm-dd or ""
};

function num(v: string, label: string, opts: { int?: boolean; max?: number } = {}): number | null | string {
  const t = v.trim();
  if (t === "") return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return `${label} must be a positive number.`;
  if (opts.int && !Number.isInteger(n)) return `${label} must be a whole number.`;
  if (n > (opts.max ?? 1e9)) return `${label} is too large.`;
  return n;
}

/** Turns the form into the settings object the database function takes (the DB re-validates everything). */
function buildSettings(i: KeySettingsInput): { settings: Record<string, unknown> } | { error: string } {
  const name = i.name.trim();
  if (name.length < 1 || name.length > 120) return { error: "Give the key a name (1-120 characters)." };
  const s: Record<string, unknown> = {};
  for (const [field, raw, label, opts] of [
    ["monthly_budget_usd", i.monthlyBudgetUsd, "Monthly budget", { max: 1e7 }],
    ["daily_budget_usd", i.dailyBudgetUsd, "Daily budget", { max: 1e7 }],
    ["rpm", i.rpm, "Requests per minute", { int: true, max: 1e7 }],
    ["tpm", i.tpm, "Tokens per minute", { int: true, max: 2e9 }],
  ] as const) {
    const n = num(raw, label, opts);
    if (typeof n === "string") return { error: n };
    if (n !== null) {
      if ((field === "rpm" || field === "tpm") && n < 1) return { error: `${label} must be at least 1 (leave empty for no limit).` };
      s[field] = n;
    }
  }
  if (i.allowedModels.length > 0) s.allowed_models = i.allowedModels;
  const ips = i.ipAllowlist.split(/[\s,]+/).filter(Boolean);
  if (ips.length > 0) s.ip_allowlist = ips;
  const tags: Record<string, string> = {};
  for (const part of i.tags.split(/[\n,]+/).map((p) => p.trim()).filter(Boolean)) {
    const [k, ...rest] = part.split("=");
    const v = rest.join("=").trim();
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k.trim()) || v === "" || v.length > 100) return { error: `Tags look like team=platform (got "${part}").` };
    tags[k.trim()] = v;
  }
  if (Object.keys(tags).length > 10) return { error: "At most 10 tags." };
  s.default_tags = tags;
  if (i.expiresAt.trim() !== "") {
    const d = new Date(`${i.expiresAt.trim()}T23:59:59Z`);
    if (Number.isNaN(d.getTime()) || d.getTime() < Date.now()) return { error: "The expiry date must be in the future." };
    s.expires_at = d.toISOString();
  }
  return { settings: s };
}

export type CreatedKey = { ok: true; secret: string; prefix: string; name: string } | { ok: false; error: string };

export async function createKey(orgId: string, projectId: string, environment: string, input: KeySettingsInput): Promise<CreatedKey> {
  if (!UUID.test(orgId) || !UUID.test(projectId) || !["live", "test"].includes(environment)) return { ok: false, error: "Invalid request." };
  const built = buildSettings(input);
  if ("error" in built) return { ok: false, error: built.error };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("create_api_key", { p_org: orgId, p_project: projectId, p_name: input.name.trim(), p_environment: environment, p_settings: built.settings });
  if (error || !data?.[0]) return fail(error, "Could not create the key.");
  revalidatePath("/keys");
  return { ok: true, secret: data[0].secret, prefix: data[0].prefix, name: input.name.trim() };
}

export async function updateKey(keyId: string, input: KeySettingsInput): Promise<ActionResult> {
  if (!UUID.test(keyId)) return { ok: false, error: "Invalid request." };
  const built = buildSettings(input);
  if ("error" in built) return { ok: false, error: built.error };
  const s = built.settings;
  const patch = {
    name: input.name.trim(),
    monthly_budget_usd: s.monthly_budget_usd ?? null,
    daily_budget_usd: s.daily_budget_usd ?? null,
    rpm: s.rpm ?? null,
    tpm: s.tpm ?? null,
    allowed_models: s.allowed_models ?? null,
    ip_allowlist: s.ip_allowlist ?? null,
    default_tags: s.default_tags ?? {},
    expires_at: s.expires_at ?? null,
  };
  const supabase = await createClient();
  const { data, error } = await supabase.from("api_keys").update(patch).eq("id", keyId).select("id");
  if (error) return fail(error, "Could not save the key settings.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to change this key (or it was revoked)." };
  revalidatePath("/keys");
  return { ok: true, message: "Key settings saved. Changes reach the gateway within a few seconds." };
}

export async function rotateKey(keyId: string, overlapHours: number): Promise<CreatedKey> {
  if (!UUID.test(keyId) || !Number.isFinite(overlapHours) || overlapHours < 0 || overlapHours > 24 * 7) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("rotate_api_key", { p_key: keyId, p_overlap: `${Math.floor(overlapHours)} hours` });
  if (error || !data?.[0]) return fail(error, "Could not rotate the key.");
  revalidatePath("/keys");
  return { ok: true, secret: data[0].secret, prefix: data[0].prefix, name: "rotated key" };
}

export async function revokeKey(keyId: string): Promise<ActionResult> {
  if (!UUID.test(keyId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("revoke_api_key", { p_key: keyId });
  if (error) return fail(error, "Could not revoke the key.");
  revalidatePath("/keys");
  return { ok: true, message: "Key revoked. It stops working within a few seconds." };
}

// ---------------------------------------------------------------- provider credentials / BYOK (module 1.20)

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8086";
const PROVIDERS = ["openai", "anthropic", "google", "deepseek", "azure-openai", "bedrock"];
const AWS_REGION = /^[a-z]{2,3}(-[a-z]+)+-[0-9]{1,2}$/;

export async function addCredential(orgId: string, provider: string, label: string, apiKey: string, baseUrl: string, region = ""): Promise<ActionResult> {
  if (!UUID.test(orgId) || !PROVIDERS.includes(provider)) return { ok: false, error: "Invalid request." };
  if (provider === "bedrock" && !AWS_REGION.test(region.trim().toLowerCase())) return { ok: false, error: "Enter an AWS region such as us-east-1." };
  if (apiKey.trim().length < 8) return { ok: false, error: "Paste the provider API key." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    // the gateway validates the key with the provider and stores it in Supabase Vault; the secret is never kept here
    res = await fetch(`${GATEWAY_URL}/admin/v1/provider-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ org_id: orgId, provider, label: label.trim(), api_key: apiKey.trim(), base_url: baseUrl.trim(), region: provider === "bedrock" ? region.trim() : "" }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now." };
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: string }; key_hint?: string; validated?: boolean } | null;
  if (!res.ok) return { ok: false, error: body?.error?.message ?? "The provider key was not saved." };
  revalidatePath("/credentials");
  return { ok: true, message: `Saved (${body?.key_hint ?? "key"})${body?.validated ? " and verified with the provider." : "."}` };
}

/** Platform admin: compare our model catalog with what each provider lists (read only). The gateway does the work and re-checks the role. */
export async function checkCatalog(): Promise<{ ok: true; report: CatalogReport } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/admin/v1/catalog-check`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}", cache: "no-store" });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now." };
  }
  const body = (await res.json().catch(() => null)) as (CatalogReport & { error?: { message?: string } }) | null;
  if (!res.ok || !body || !Array.isArray(body.providers)) return { ok: false, error: body?.error?.message ?? "The check could not run." };
  return { ok: true, report: { checked_at: body.checked_at, providers: body.providers } };
}

export async function revokeCredential(id: string): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("revoke_provider_credential", { p_id: id });
  if (error) return fail(error, "Could not revoke the credential.");
  revalidatePath("/credentials");
  return { ok: true, message: "Provider key revoked and its secret deleted." };
}

export async function setCredentialMode(orgId: string, mode: string, fallback: boolean): Promise<ActionResult> {
  if (!UUID.test(orgId) || !["platform", "byok", "hybrid"].includes(mode)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("orgs").update({ credential_mode: mode, byok_fallback_to_platform: mode === "byok" ? fallback : false }).eq("id", orgId).select("id");
  if (error) return fail(error, "Could not change the mode.");
  if (!data || data.length === 0) return { ok: false, error: "Only owners and admins can change this." };
  revalidatePath("/credentials");
  return { ok: true, message: "Saved. Gateways pick this up within a few seconds." };
}

// ---------------------------------------------------------------- logs + privacy (module 2.3)


/** One request for the detail drawer. The org comes from the verified session, never from the caller. */
export async function getLogDetail(requestId: string): Promise<{ ok: true; detail: LogDetail } | { ok: false; error: string }> {
  const ctx = await requireCap("logs.view");
  try {
    return { ok: true, detail: await logDetail(ctx.org.id, requestId) };
  } catch {
    return { ok: false, error: "The log store is not reachable right now." };
  }
}

/** The spans of one request for the drawer's waterfall (org from the session, never from the caller). */
export async function getTrace(requestId: string): Promise<{ ok: true; spans: SpanRow[] } | { ok: false; error: string }> {
  const ctx = await requireCap("logs.view");
  try {
    return { ok: true, spans: await traceSpans(ctx.org.id, requestId) };
  } catch {
    return { ok: false, error: "The trace store is not reachable right now." };
  }
}

// ---------------------------------------------------------------- feedback on requests (module 3.2b)

export type FeedbackItem = {
  id: string; rating: 1 | -1 | null; score: number; comment: string | null; source: "api" | "dashboard";
  who: string; mine: boolean; updated_at: string;
};

/** All feedback on one request (RLS: the user's own org only), with who gave it. */
export async function getFeedback(requestId: string): Promise<{ ok: true; items: FeedbackItem[]; canRate: boolean } | { ok: false; error: string }> {
  const ctx = await requireCap("logs.view");
  if (!/^req_[0-9a-f]{24}$/.test(requestId)) return { ok: false, error: "Unknown request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("feedback").select("id,rating,score,comment,source,user_id,key_id,updated_at")
    .eq("org_id", ctx.org.id).eq("request_id", requestId).order("updated_at", { ascending: true });
  if (error) return { ok: false, error: "Feedback could not be loaded." };
  const keyIds = [...new Set((data ?? []).map((r) => r.key_id).filter(Boolean))] as string[];
  const prefixes = new Map<string, string>();
  if (keyIds.length) { // analysts cannot read api_keys: they just see "an API key"
    const { data: keys } = await supabase.from("api_keys").select("id,prefix").in("id", keyIds);
    for (const k of keys ?? []) prefixes.set(k.id, k.prefix);
  }
  const items: FeedbackItem[] = (data ?? []).map((r) => {
    const mine = r.user_id === ctx.user.id;
    const who = r.source === "api" ? `API key ${prefixes.get(r.key_id ?? "") ?? ""}`.trim() : mine ? "You" : "A teammate";
    return { id: r.id, rating: r.rating, score: Number(r.score), comment: r.comment, source: r.source, who, mine, updated_at: r.updated_at };
  });
  return { ok: true, items, canRate: can(ctx.role, "feedback.give") };
}

/** Thumb a request up or down (or take the thumb back) from the Logs page. The gateway checks the role and that the request
 *  belongs to the org; the org comes from the session, never from the caller. */
export async function giveFeedback(requestId: string, rating: "up" | "down" | "none", comment = ""): Promise<ActionResult> {
  const ctx = await requireCap("logs.view");
  if (!can(ctx.role, "feedback.give")) return { ok: false, error: "Only owners, admins and developers can rate requests." };
  if (!/^req_[0-9a-f]{24}$/.test(requestId) || !["up", "down", "none"].includes(rating) || comment.length > 2000) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/admin/v1/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ org_id: ctx.org.id, request_id: requestId, rating, comment: comment.trim() }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now." };
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) return { ok: false, error: body?.error?.message ?? "Your rating was not saved." };
  return { ok: true, message: rating === "none" ? "Rating removed." : "Thanks, rating saved." };
}

export async function updateLogSettings(orgId: string, storeBodies: boolean, retentionDays: number): Promise<ActionResult> {
  if (!UUID.test(orgId) || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) return { ok: false, error: "Retention must be a whole number of days from 1 to 365." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("orgs").update({ store_bodies: storeBodies, retention_days: retentionDays }).eq("id", orgId).select("id");
  if (error) return fail(error, "Could not save the settings.");
  if (!data || data.length === 0) return { ok: false, error: "Only owners and admins can change this." };
  revalidatePath("/settings");
  return { ok: true, message: "Saved. The gateway picks this up within a minute; bodies already stored stay until retention removes them." };
}

// ---------------------------------------------------------------- customer (tag) budgets (module 2.4; table from 2.2)

function parseBudget(usd: number): string | null {
  return Number.isFinite(usd) && usd >= 0 && usd <= 10_000_000 ? null : "Enter a monthly budget in USD (0 to 10,000,000; 0 blocks the customer).";
}

export async function createTagBudget(orgId: string, tagKey: string, tagValue: string, usd: number): Promise<ActionResult> {
  const key = tagKey.trim();
  const value = tagValue.trim();
  const bad = parseBudget(usd);
  if (!UUID.test(orgId) || bad) return { ok: false, error: bad ?? "Invalid request." };
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) return { ok: false, error: "The tag name can use letters, digits, _ . - (up to 40 characters)." };
  if (value.length < 1 || value.length > 100) return { ok: false, error: "The tag value must be 1-100 characters." };
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from("tag_budgets").insert({ org_id: orgId, tag_key: key, tag_value: value, monthly_budget_usd: Math.round(usd * 100) / 100, created_by: auth.user?.id });
  if (error) return error.code === "23505" ? { ok: false, error: `${key}=${value} already has a budget. Edit it below.` } : fail(error, "Could not save the budget. Only owners and admins can.");
  revalidatePath("/usage");
  return { ok: true, message: `Budget saved: requests tagged ${key}=${value} are refused (HTTP 402) once they reach it this month. It takes effect within a minute.` };
}

export async function updateTagBudget(id: string, usd: number): Promise<ActionResult> {
  const bad = parseBudget(usd);
  if (!UUID.test(id) || bad) return { ok: false, error: bad ?? "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("tag_budgets").update({ monthly_budget_usd: Math.round(usd * 100) / 100 }).eq("id", id).select("id");
  if (error) return fail(error, "Could not update the budget.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to change this budget." };
  revalidatePath("/usage");
  return { ok: true, message: "Budget updated." };
}

export async function deleteTagBudget(id: string): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("tag_budgets").delete().eq("id", id).select("id");
  if (error) return fail(error, "Could not delete the budget.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to delete this budget." };
  revalidatePath("/usage");
  return { ok: true, message: "Budget removed." };
}

// ---------------------------------------------------------------- alerts (module 2.5)

export type RuleInput = {
  name: string;
  type: "budget" | "spend_anomaly" | "error_rate" | "latency" | "provider_outage" | "quality_drop";
  projectId: string; // "" = whole org
  channelIds: string[];
  enabled: boolean;
  thresholds: string; // budget: "50, 80, 100"
  multiplier: string;
  minHourlyUsd: string;
  thresholdPct: string;
  p95Ms: string;
  windowMinutes: string;
  minRequests: string;
  model: string;
  minStatus: string; // provider_outage: outage | degraded
  provider: string; // provider_outage: optional single provider id
  qDrop: string; // quality_drop: alert when the average score falls by more than this (0.01-1)
  qDays: string; // quality_drop: compare the last N days with the N before (1-30)
  qMin: string; // quality_drop: scores needed in each period
};

function ruleParams(i: RuleInput): { params: Record<string, unknown> } | { error: string } {
  const n = (v: string, label: string, min: number, max: number, int = false): number | string => {
    const x = Number(v);
    if (v.trim() === "" || !Number.isFinite(x) || x < min || x > max || (int && !Number.isInteger(x))) return `${label} must be ${int ? "a whole number" : "a number"} between ${min} and ${max}.`;
    return x;
  };
  if (i.type === "provider_outage") {
    const provider = i.provider.trim();
    if (!["outage", "degraded"].includes(i.minStatus)) return { error: "Choose outage or degraded." };
    if (provider && !/^[a-z0-9_-]{1,40}$/.test(provider)) return { error: "The provider must be an id such as openai or azure-openai." };
    return { params: { min_status: i.minStatus, ...(provider ? { provider } : {}) } };
  }
  const model = i.model.trim();
  if (model && !/^[a-z0-9][a-z0-9._/-]{0,99}$/.test(model)) return { error: "The model must be a model id such as gpt-5-mini." };
  const extra = model ? { model } : {};
  if (i.type === "budget") {
    const t = i.thresholds.split(/[\s,]+/).filter(Boolean).map(Number);
    if (t.length < 1 || t.length > 5 || t.some((x) => !Number.isInteger(x) || x < 1 || x > 100)) return { error: "Thresholds are 1 to 5 whole percentages between 1 and 100, for example 50, 80, 100." };
    return { params: { thresholds: [...new Set(t)].sort((a, b) => a - b) } };
  }
  const fields: [string, string, string, number, number, boolean][] =
    i.type === "spend_anomaly" ? [["multiplier", i.multiplier, "Multiplier", 1.5, 100, false], ["min_hourly_usd", i.minHourlyUsd, "Minimum hourly spend (USD)", 0, 1_000_000, false]]
    : i.type === "quality_drop" ? [["drop", i.qDrop, "Score drop", 0.01, 1, false], ["window_days", i.qDays, "Days to compare", 1, 30, true], ["min_scores", i.qMin, "Minimum scores", 1, 1_000_000, true]]
    : i.type === "error_rate" ? [["threshold_pct", i.thresholdPct, "Error-rate threshold (%)", 0.1, 100, false], ["window_minutes", i.windowMinutes, "Window (minutes)", 1, 60, true], ["min_requests", i.minRequests, "Minimum requests", 1, 1_000_000, true]]
    : [["p95_ms", i.p95Ms, "p95 latency target (ms)", 1, 600_000, true], ["window_minutes", i.windowMinutes, "Window (minutes)", 1, 60, true], ["min_requests", i.minRequests, "Minimum requests", 1, 1_000_000, true]];
  const params: Record<string, unknown> = { ...extra };
  for (const [key, raw, label, min, max, int] of fields) {
    const v = n(raw, label, min, max, int);
    if (typeof v === "string") return { error: v };
    params[key] = v;
  }
  return { params };
}

export async function saveRule(orgId: string, ruleId: string | null, input: RuleInput): Promise<ActionResult> {
  const name = input.name.trim();
  if (!UUID.test(orgId) || (ruleId !== null && !UUID.test(ruleId))) return { ok: false, error: "Invalid request." };
  if (name.length < 1 || name.length > 120) return { ok: false, error: "Give the rule a name (1-120 characters)." };
  if (input.projectId !== "" && !UUID.test(input.projectId)) return { ok: false, error: "Invalid project." };
  if (!input.channelIds.every((c) => UUID.test(c))) return { ok: false, error: "Invalid channel." };
  const built = ruleParams(input);
  if ("error" in built) return { ok: false, error: built.error };
  const supabase = await createClient();
  const row = { name, project_id: input.projectId || null, params: built.params, channel_ids: input.channelIds, enabled: input.enabled };
  if (ruleId) {
    const { data, error } = await supabase.from("alert_rules").update(row).eq("id", ruleId).select("id");
    if (error) return fail(error, "Could not save the rule.");
    if (!data || data.length === 0) return { ok: false, error: "You are not allowed to change this rule." };
  } else {
    const { data: auth } = await supabase.auth.getUser();
    const { error } = await supabase.from("alert_rules").insert({ ...row, org_id: orgId, type: input.type, created_by: auth.user?.id });
    if (error) return fail(error, "Could not create the rule. Only owners and admins can.");
  }
  revalidatePath("/alerts");
  return { ok: true, message: "Rule saved. The alert worker picks it up on its next cycle (within a minute)." };
}

export async function toggleRule(ruleId: string, enabled: boolean): Promise<ActionResult> {
  if (!UUID.test(ruleId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("alert_rules").update({ enabled }).eq("id", ruleId).select("id");
  if (error) return fail(error, "Could not change the rule.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to change this rule." };
  revalidatePath("/alerts");
  return { ok: true };
}

export async function deleteRule(ruleId: string): Promise<ActionResult> {
  if (!UUID.test(ruleId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("alert_rules").delete().eq("id", ruleId).select("id");
  if (error) return fail(error, "Could not delete the rule.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to delete this rule." };
  revalidatePath("/alerts");
  return { ok: true, message: "Rule deleted (its alert history goes with it)." };
}

export async function createChannel(orgId: string, type: string, name: string, target: string): Promise<ActionResult> {
  const n = name.trim();
  const t = target.trim();
  if (!UUID.test(orgId) || !["email", "slack", "webhook"].includes(type)) return { ok: false, error: "Invalid request." };
  if (n.length < 1 || n.length > 120) return { ok: false, error: "Give the channel a name (1-120 characters)." };
  if (type === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t)) return { ok: false, error: "Enter a valid email address." };
  if (type === "slack" && !/^https:\/\/hooks\.slack\.com\//.test(t)) return { ok: false, error: "Paste a Slack incoming-webhook URL (https://hooks.slack.com/services/...)." };
  if (type === "webhook" && !/^https:\/\/[^\s]+$/.test(t)) return { ok: false, error: "A webhook must be an https:// URL." };
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from("alert_channels").insert({ org_id: orgId, type, name: n, target: t, created_by: auth.user?.id });
  if (error) return fail(error, "Could not save the channel. Only owners and admins can.");
  revalidatePath("/alerts");
  return { ok: true, message: type === "email" ? "Channel saved. Email is delivered only when the server has SMTP configured." : "Channel saved." };
}

export async function toggleChannel(id: string, enabled: boolean): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("alert_channels").update({ enabled }).eq("id", id).select("id");
  if (error) return fail(error, "Could not change the channel.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to change this channel." };
  revalidatePath("/alerts");
  return { ok: true };
}

export async function deleteChannel(id: string): Promise<ActionResult> {
  if (!UUID.test(id)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { data, error } = await supabase.from("alert_channels").delete().eq("id", id).select("id");
  if (error) return fail(error, "Could not delete the channel.");
  if (!data || data.length === 0) return { ok: false, error: "You are not allowed to delete this channel." };
  revalidatePath("/alerts");
  return { ok: true, message: "Channel deleted." };
}

// ---------------------------------------------------------------- billing: prepaid credits (module 2.8)

/** Start a top-up. The gateway re-checks that the signed-in user may manage this org's billing and that the amount is in range. */
export async function startCheckout(orgId: string, amountUsd: number): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
  if (!UUID.test(orgId) || !Number.isFinite(amountUsd)) return { ok: false, error: "Enter an amount." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/admin/v1/billing/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ org_id: orgId, amount_usd: amountUsd, provider: "dummy" }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now." };
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: string }; ref?: string } | null;
  if (!res.ok || !body?.ref) return { ok: false, error: body?.error?.message ?? "Could not start the checkout." };
  return { ok: true, ref: body.ref };
}

/**
 * DEV ONLY: stands in for a payment processor. It sends the gateway a correctly SIGNED webhook, exactly the path a real
 * processor's webhook takes, so nothing about crediting is faked. A real provider (Stripe/Razorpay) replaces this page.
 */
export async function simulatePayment(ref: string, outcome: "succeeded" | "failed"): Promise<ActionResult> {
  const secret = process.env.BILLING_DUMMY_SECRET;
  if (!secret) return { ok: false, error: "The test payment provider is not configured (BILLING_DUMMY_SECRET)." };
  if (!/^pay_[0-9a-f]{24}$/.test(ref)) return { ok: false, error: "Invalid payment." };
  const supabase = await createClient();
  // RLS: only owners, admins and billing members of the payment's org can even see it; same people may pay it
  const { data: pay } = await supabase.from("payments").select("id, org_id, amount_cents, status").eq("provider", "dummy").eq("provider_ref", ref).maybeSingle();
  if (!pay) return { ok: false, error: "Payment not found." };
  if (pay.status !== "pending") return { ok: false, error: `This payment is already ${pay.status}.` };
  const body = JSON.stringify({
    id: `evt_${randomBytes(12).toString("hex")}`,
    type: outcome === "succeeded" ? "payment.succeeded" : "payment.failed",
    payment_ref: ref,
    amount_cents: pay.amount_cents,
    ...(outcome === "failed" ? { failure_reason: "Declined (test)" } : {}),
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/billing/webhooks/dummy`, { method: "POST", headers: { "Content-Type": "application/json", "X-Dummy-Signature": sig }, body, cache: "no-store" });
  } catch {
    return { ok: false, error: "The gateway is not reachable right now." };
  }
  if (!res.ok) return { ok: false, error: "The payment could not be processed. Please try again." };
  revalidatePath("/billing");
  return { ok: true, message: outcome === "succeeded" ? "Payment received. Your credit was added." : "Payment declined." };
}

export type PlatformSettings = { markup: number; byok: number; free: number; min: number; max: number; enforce: boolean };

export async function savePlatformSettings(s: PlatformSettings): Promise<ActionResult> {
  const nums = [s.markup, s.byok, s.free, s.min, s.max];
  if (nums.some((n) => !Number.isFinite(n) || n < 0) || s.markup > 500 || s.byok > 100 || s.min <= 0 || s.max < s.min) return { ok: false, error: "Check the numbers: markup 0-500%, fee 0-100%, minimum above zero, maximum at least the minimum." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_settings", { p_markup: s.markup, p_byok: s.byok, p_free: s.free, p_min: s.min, p_max: s.max, p_enforce: s.enforce });
  if (error) return fail(error, "Could not save the settings.");
  revalidatePath("/admin/billing");
  return { ok: true, message: "Saved. Gateways pick up new prices within 30 seconds." };
}

export async function saveOrgPricing(orgId: string, markup: number | null, byok: number | null, enforced: boolean): Promise<ActionResult> {
  if (!UUID.test(orgId) || [markup, byok].some((n) => n !== null && (!Number.isFinite(n) || n < 0 || n > 500))) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_org", { p_org: orgId, p_markup: markup, p_byok: byok, p_enforced: enforced });
  if (error) return fail(error, "Could not save.");
  revalidatePath("/admin/billing");
  return { ok: true, message: "Organization pricing saved." };
}

export async function grantCredit(orgId: string, usd: number, note: string): Promise<ActionResult> {
  if (!UUID.test(orgId) || !Number.isFinite(usd) || usd === 0 || Math.abs(usd) > 100000) return { ok: false, error: "Enter a non-zero amount (at most $100,000)." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_grant", { p_org: orgId, p_usd: usd, p_note: note.trim().slice(0, 200) });
  if (error) return fail(error, "Could not adjust the credit.");
  revalidatePath("/admin/billing");
  return { ok: true, message: `${usd > 0 ? "Added" : "Removed"} $${Math.abs(usd).toFixed(2)}.` };
}

// ---------------------------------------------------------------- playground

export type PlaygroundResult =
  | { ok: true; text: string; model: string; provider: string; cache: string; promptTokens: number; completionTokens: number; ms: number; traceId: string; requestId: string; promptVersion: string }
  | { ok: false; error: string };

type PlaygroundCheck = { ok: true; tokens: number; token: string } | { ok: false; error: string };

/** Shared checks and the user's session token for the playground actions. */
async function playgroundSetup(orgId: string, projectId: string, models: string[], system: string, prompt: string, maxTokens: number): Promise<PlaygroundCheck> {
  if (!UUID.test(orgId) || !UUID.test(projectId)) return { ok: false, error: "Choose a project first." };
  if (models.length === 0 || models.some((m) => !/^[A-Za-z0-9._:\/-]{1,100}$/.test(m))) return { ok: false, error: "Choose a model." };
  if (prompt.trim().length === 0) return { ok: false, error: "Type a prompt first." };
  if (prompt.length > 20_000 || system.length > 5_000) return { ok: false, error: "That prompt is too long for the playground." };
  const supabase = await createClient();
  const { data: sess } = await supabase.auth.getSession();
  const token = sess.session?.access_token;
  if (!token) return { ok: false, error: "Your session expired. Sign in again." };
  return { ok: true, tokens: Math.min(Math.max(Math.round(maxTokens) || 256, 1), 2000), token };
}

/** The Playground key is fetched by THIS server from the gateway after it checked the user's role; it never reaches the browser. */
async function playgroundKey(token: string, orgId: string, projectId: string): Promise<{ ok: true; secret: string } | { ok: false; error: string }> {
  try {
    const kr = await fetch(`${GATEWAY_URL}/admin/v1/playground-key`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ org_id: orgId, project_id: projectId }), cache: "no-store" });
    const kb = (await kr.json().catch(() => null)) as { secret?: string; error?: { message?: string } } | null;
    if (!kr.ok || !kb?.secret) return { ok: false, error: kb?.error?.message ?? "The playground is not available right now." };
    return { ok: true, secret: kb.secret };
  } catch {
    return { ok: false, error: "The gateway did not answer in time. Is it running?" };
  }
}

async function chatRaw(secret: string, model: string, payload: Record<string, unknown>): Promise<PlaygroundResult> {
  try {
    const t0 = Date.now();
    const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(60_000),
    });
    const ms = Date.now() - t0;
    const body = (await res.json().catch(() => null)) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; model?: string; error?: { message?: string } } | null;
    if (!res.ok) return { ok: false, error: body?.error?.message ?? `The gateway answered with an error (${res.status}).` };
    return {
      ok: true,
      text: body?.choices?.[0]?.message?.content ?? "",
      model: body?.model ?? model,
      provider: res.headers.get("x-gateway-provider") ?? "",
      cache: res.headers.get("x-gateway-cache") ?? "",
      promptTokens: body?.usage?.prompt_tokens ?? 0,
      completionTokens: body?.usage?.completion_tokens ?? 0,
      ms,
      traceId: res.headers.get("x-gateway-trace-id") ?? "",
      requestId: res.headers.get("x-request-id") ?? "",
      promptVersion: res.headers.get("x-gateway-prompt-version") ?? "",
    };
  } catch {
    return { ok: false, error: "The gateway did not answer in time. Is it running?" };
  }
}

function chatOnce(secret: string, model: string, system: string, prompt: string, tokens: number): Promise<PlaygroundResult> {
  const messages = [...(system.trim() ? [{ role: "system", content: system.trim() }] : []), { role: "user", content: prompt }];
  return chatRaw(secret, model, { model, messages, max_tokens: tokens });
}

/** Module 3.7c "Test in Playground": sends a STORED prompt through the gateway exactly like an app would (label or version, variables). */
export async function runStoredPrompt(orgId: string, projectId: string, slug: string, ref: { label?: string; version?: number }, variables: Record<string, string>, maxTokens: number): Promise<PlaygroundResult> {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(slug)) return { ok: false, error: "Unknown prompt." };
  if (ref.label !== undefined && !/^[a-z0-9][a-z0-9_-]{0,30}$/.test(ref.label)) return { ok: false, error: "Unknown label." };
  if (ref.version !== undefined && !(Number.isInteger(ref.version) && ref.version >= 1)) return { ok: false, error: "Unknown version." };
  if (Object.entries(variables).some(([k, v]) => k.length > 64 || v.length > 20_000)) return { ok: false, error: "A variable is too long for the playground." };
  const c = await playgroundSetup(orgId, projectId, ["stored-prompt"], "", "-", maxTokens);
  if (!c.ok) return c;
  const k = await playgroundKey(c.token, orgId, projectId);
  if (!k.ok) return k;
  const prompt: Record<string, unknown> = { id: slug, variables };
  if (ref.version !== undefined) prompt.version = ref.version; else prompt.label = ref.label ?? "production";
  return chatRaw(k.secret, slug, { prompt, max_tokens: c.tokens });
}

/** Sends one prompt through the gateway exactly like an app would (so it is logged, limited and billed the same). */
export async function runPlayground(orgId: string, projectId: string, model: string, system: string, prompt: string, maxTokens: number): Promise<PlaygroundResult> {
  const c = await playgroundSetup(orgId, projectId, [model], system, prompt, maxTokens);
  if (!c.ok) return c;
  const k = await playgroundKey(c.token, orgId, projectId);
  if (!k.ok) return k;
  return chatOnce(k.secret, model, system, prompt, c.tokens);
}

/** Compare mode (module 3.6): the same prompt to 2-4 models in parallel; one entry per model, in order. */
export async function runCompare(orgId: string, projectId: string, models: string[], system: string, prompt: string, maxTokens: number): Promise<{ ok: true; results: PlaygroundResult[] } | { ok: false; error: string }> {
  if (models.length < 2 || models.length > 4) return { ok: false, error: "Pick 2 to 4 models to compare." };
  const c = await playgroundSetup(orgId, projectId, models, system, prompt, maxTokens);
  if (!c.ok) return c;
  const k = await playgroundKey(c.token, orgId, projectId);
  if (!k.ok) return k;
  return { ok: true, results: await Promise.all(models.map((m) => chatOnce(k.secret, m, system, prompt, c.tokens))) };
}

/** What each request cost, read from the request log (it is written a moment after the answer). Missing ids are not logged yet. */
export async function compareCosts(requestIds: string[]): Promise<Record<string, { costUsd: number; billedUsd: number }>> {
  const ctx = await requireCap("keys.manage");
  const ids = requestIds.filter((i) => /^req_[0-9a-f]{24}$/.test(i)).slice(0, 4);
  if (ids.length === 0) return {};
  const { chQuery } = await import("@/lib/clickhouse");
  try {
    const rows = await chQuery<{ request_id: string; cost: number; billed: number }>(
      "SELECT request_id, toFloat64(cost_usd) AS cost, toFloat64(billed_usd) AS billed FROM gateway.requests WHERE org_id = {org:UUID} AND request_id IN {ids:Array(String)} AND created_at >= now() - INTERVAL 1 DAY",
      { org: ctx.org.id, ids: `['${ids.join("','")}']` },
    );
    return Object.fromEntries(rows.map((r) => [r.request_id, { costUsd: r.cost, billedUsd: r.billed }]));
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- command palette: model search

/** Model ids and names for the ⌘K palette (same catalog the public Models page shows). */
export async function listModelsForSearch(): Promise<{ id: string; name: string; vendor: string | null }[]> {
  const { loadCatalog } = await import("@/lib/catalog");
  const c = await loadCatalog();
  return c.models.map((m) => ({ id: m.id, name: m.name, vendor: m.vendor }));
}

// ---------------------------------------------------------------- platform admin: provider prices per model route

/** Sets a route's provider price (USD per 1M tokens, before markup) and marks it verified. The database allows platform admins only. */
const SCORE_TASKS = ["general", "tool_use", "vision", "extraction", "classification", "code", "creative", "qa", "reasoning", "rewriting", "summarization", "translation", "other"];
/** Platform admin: set our baseline quality (0..1) of a model for a task. Saving marks it verified and moves every organization's blend. */
export async function saveModelScore(model: string, task: string, quality: number, note: string): Promise<ActionResult> {
  if (!/^[a-z0-9][a-z0-9._/-]{0,99}$/.test(model) || !SCORE_TASKS.includes(task)) return { ok: false, error: "Invalid request." };
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) return { ok: false, error: "Quality is a number between 0 and 1." };
  if (note.length > 300) return { ok: false, error: "The note is at most 300 characters." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_set_score", { p_model: model, p_task: task, p_quality: quality, p_verified: true, p_note: note });
  if (error) return fail(error, "Could not save the score.");
  revalidatePath("/admin/billing");
  return { ok: true, message: "Score saved and marked as verified." };
}

// ---------------------------------------------------------------- platform admin: catalog (providers and provider offers)

const ADMIN_PATHS = ["/admin/catalog", "/admin/billing", "/models"];
const revalidateCatalog = () => ADMIN_PATHS.forEach((p) => revalidatePath(p));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
  if (routeId !== null && !UUID_RE.test(routeId)) return { ok: false, error: "Invalid request." };
  const bad = validateOfferForm(form, routeId === null);
  if (bad) return { ok: false, error: bad };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_route", { p_route: routeId, p_data: offerPatch(form, routeId === null) });
  if (error) return fail(error, "Could not save the offer.");
  revalidateCatalog();
  return { ok: true, message: LIVE };
}

/** Switch one offer on or off. */
export async function setOfferEnabled(routeId: string, enabled: boolean): Promise<ActionResult> {
  if (!UUID_RE.test(routeId)) return { ok: false, error: "Invalid request." };
  const supabase = await createClient();
  const { error } = await supabase.rpc("platform_save_route", { p_route: routeId, p_data: { enabled } });
  if (error) return fail(error, "Could not change the offer.");
  revalidateCatalog();
  return { ok: true, message: enabled ? "Offer switched on. Gateways pick it up within about a minute." : "Offer switched off. It stops being served within about a minute." };
}

/** Set the failover order of one model's offers: the first id is tried first. Every offer of the model must be listed exactly once. */
export async function reorderOffers(model: string, routeIds: string[]): Promise<ActionResult> {
  if (!/^[a-z0-9][a-z0-9._-]{0,98}$/.test(model) || routeIds.length === 0 || routeIds.length > 50 || !routeIds.every((i) => UUID_RE.test(i))) return { ok: false, error: "Invalid request." };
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
