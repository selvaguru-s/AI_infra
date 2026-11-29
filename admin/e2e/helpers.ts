import { expect, type Page } from "@playwright/test";
import { totp } from "./totp";

// Admin helpers for the UI test: they use the SERVICE key from the environment (tests only, never shipped to the browser).
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
export const PASSWORD = "E2e-Passw0rd-fixed-9x";

async function admin(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SB}${path}`, { ...init, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

export async function ensureUser(email: string): Promise<string> {
  const created = await admin("/auth/v1/admin/users", { method: "POST", body: JSON.stringify({ email, password: PASSWORD, email_confirm: true }) });
  if (created.status < 300) return created.body.id;
  const list = await admin("/auth/v1/admin/users?per_page=1000");
  return list.body.users.find((u: { email: string }) => u.email === email).id;
}

/** Removes an organization (service key bypasses RLS): the last-owner guard lets a whole org be deleted. */
export async function deleteOrgsNamed(name: string) {
  await admin(`/rest/v1/orgs?name=eq.${encodeURIComponent(name)}`, { method: "DELETE" });
}

export async function rows(path: string) {
  return (await admin(`/rest/v1/${path}`)).body as Record<string, unknown>[];
}

export async function deleteUserAndPersonalOrgs(userId: string) {
  const owned = (await rows(`org_members?user_id=eq.${userId}&role=eq.owner&select=org_id`)) as { org_id: string }[];
  for (const o of owned) await admin(`/rest/v1/orgs?id=eq.${o.org_id}`, { method: "DELETE" });
  return (await admin(`/auth/v1/admin/users/${userId}`, { method: "DELETE" })).status;
}

export async function listUserIds(emailPrefix: string): Promise<string[]> {
  const list = await admin("/auth/v1/admin/users?per_page=1000");
  return (list.body.users as { id: string; email?: string }[]).filter((u) => u.email?.startsWith(emailPrefix)).map((u) => u.id);
}

// ---- ClickHouse seeding for the Logs UI test (local dev ClickHouse; never the dashboard's own read path) ----
const CH = process.env.CLICKHOUSE_URL ?? "http://localhost:8123";
export async function chExec(sql: string, body?: string) {
  const res = await fetch(`${CH}/?query=${encodeURIComponent(sql)}`, { method: "POST", body });
  const text = await res.text();
  if (!res.ok) throw new Error(`ClickHouse: ${text.slice(0, 300)}`);
  return text.trim();
}
export async function chUp(): Promise<boolean> {
  try { return (await fetch(`${CH}/ping`)).ok; } catch { return false; }
}

/** PATCH rows through PostgREST with the service key (tests only). */
export async function patchRow(path: string, body: unknown) {
  return (await admin(`/rest/v1/${path}`, { method: "PATCH", body: JSON.stringify(body) })).status;
}

/** POST rows through PostgREST with the service key (tests only). Returns the created rows. */
export async function insertRows(table: string, body: unknown) {
  const r = await admin(`/rest/v1/${table}`, { method: "POST", body: JSON.stringify(body), headers: { Prefer: "return=representation" } });
  if (r.status >= 300) throw new Error(`insert into ${table}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as Record<string, unknown>[];
}

/** Calls a database function with the service key (tests only). */
export async function rpc(name: string, args: unknown) {
  const r = await admin(`/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
  if (r.status >= 300) throw new Error(`rpc ${name}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as Record<string, unknown>[];
}


// ---- Phase 4 P3b: operators need two-factor login. The test plays the phone. ----
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const operatorSecrets = new Map<string, string>();

async function authAs(path: string, token: string, body: unknown) {
  const r = await fetch(`${SB}/auth/v1${path}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error(`auth ${path}: ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}

/**
 * The TOTP key of a test operator, set up once per test run: old factors are removed (their keys cannot be read back),
 * then a new one is enrolled and verified through the Auth API with the operator's password. `fresh` = it was just made.
 */
export async function operatorSecret(email: string): Promise<{ secret: string; fresh: boolean }> {
  const known = operatorSecrets.get(email);
  if (known) return { secret: known, fresh: false };
  const id = await ensureUser(email);
  const factors = (await admin(`/auth/v1/admin/users/${id}/factors`)).body as { id: string }[] | null;
  for (const f of factors ?? []) await admin(`/auth/v1/admin/users/${id}/factors/${f.id}`, { method: "DELETE" });
  const tok = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  const { access_token } = (await tok.json()) as { access_token: string };
  const f = (await authAs("/factors", access_token, { factor_type: "totp", friendly_name: "e2e" })) as { id: string; totp: { secret: string } };
  const ch = (await authAs(`/factors/${f.id}/challenge`, access_token, {})) as { id: string };
  await authAs(`/factors/${f.id}/verify`, access_token, { challenge_id: ch.id, code: totp(f.totp.secret) });
  operatorSecrets.set(email, f.totp.secret);
  return { secret: f.totp.secret, fresh: true };
}

/** After the password step an operator lands on /mfa: enter the current code. */
export async function passOperatorMfa(page: Page, email: string) {
  await expect(page).toHaveURL(/\/mfa$/);
  const { secret, fresh } = await operatorSecret(email);
  if (fresh) {
    // replacing the factors through the Auth admin API ends the user's open sessions: sign in again with the password
    await page.context().clearCookies();
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/mfa$/);
  }
  await expect(page.getByRole("heading", { name: "Enter your sign-in code" })).toBeVisible();
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByRole("button", { name: "Verify" }).click();
}
