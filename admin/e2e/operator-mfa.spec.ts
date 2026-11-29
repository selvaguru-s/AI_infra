import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { ensureUser, PASSWORD, rows } from "./helpers";
import { totp } from "./totp";

// Phase 4 P3b: an operator must set up two-factor login before any operator page opens, and the database refuses a
// password-only operator session (checked through the Supabase API directly, not only in this app).
const OP = "e2e-mfa-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
let opId = "";

const svc = (path: string, init: RequestInit = {}) =>
  fetch(`${SB}${path}`, { ...init, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });

async function reset() {
  opId = await ensureUser(OP);
  const factors = (await (await svc(`/auth/v1/admin/users/${opId}/factors`)).json()) as { id: string }[];
  for (const f of factors ?? []) await svc(`/auth/v1/admin/users/${opId}/factors/${f.id}`, { method: "DELETE" });
  await svc("/rest/v1/platform_admins", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify({ user_id: opId }) });
}

test.describe.serial("operator two-factor login", () => {
  test.beforeAll(reset);
  test.afterAll(async () => {
    await svc(`/rest/v1/platform_admins?user_id=eq.${opId}`, { method: "DELETE" });
    for (const o of (await rows(`org_members?user_id=eq.${opId}&role=eq.owner&select=org_id`)) as { org_id: string }[]) await svc(`/rest/v1/orgs?id=eq.${o.org_id}`, { method: "DELETE" });
    await svc(`/auth/v1/admin/users/${opId}`, { method: "DELETE" });
  });

  test("a password-only operator session is refused by the database", async () => {
    const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: OP, password: PASSWORD }) });
    const { access_token } = (await t.json()) as { access_token: string };
    const call = (fn: string) => fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" }, body: "{}" });
    expect(await (await call("is_platform_admin")).json()).toBe(false);
    const routes = await call("platform_list_routes");
    expect(routes.status).toBe(403); // 42501 from the database
  });

  test("a new operator must set up two-factor login; then the operator pages open", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OP);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/mfa$/);
    await expect(page.getByRole("heading", { name: "Set up two-factor login" })).toBeVisible();
    for (const path of ["/catalog", "/pricing"]) { await page.goto(path); await expect(page).toHaveURL(/\/mfa$/); } // nothing opens before
    const secret = ((await page.getByTestId("totp-secret").textContent()) ?? "").trim();
    await page.getByLabel("6-digit code").fill("123456" === totp(secret) ? "654321" : "123456");
    await page.getByRole("button", { name: "Turn on two-factor login" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "That code is not right" })).toBeVisible();
    await page.getByLabel("6-digit code").fill(totp(secret));
    await page.getByRole("button", { name: "Turn on two-factor login" }).click();
    await expect(page).toHaveURL("http://localhost:3100/catalog");

    // the next sign-in asks for the code
    await page.context().clearCookies();
    await page.goto("/login");
    await page.getByLabel("Email").fill(OP);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Enter your sign-in code" })).toBeVisible();
    await page.getByLabel("6-digit code").fill(totp(secret));
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page).toHaveURL("http://localhost:3100/catalog");
  });

  for (const theme of ["light", "dark"] as const) {
    test(`the setup page fits 390 px and passes axe in ${theme} mode`, async ({ page }) => {
      await reset(); // back to "no authenticator yet"
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/login");
      await page.getByLabel("Email").fill(OP);
      await page.getByLabel("Password").fill(PASSWORD);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Set up two-factor login" })).toBeVisible();
      await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
    });
  }
});
