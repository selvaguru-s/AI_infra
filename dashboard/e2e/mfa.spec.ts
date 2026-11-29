import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";
import { freshCode } from "./totp";

// Phase 4 P3a: two-factor login. The test plays the phone (e2e/totp.ts computes the codes from the key shown at setup).
// An owner sets up 2FA and requires it for the org; a member without 2FA is sent to set it up; the database hides the org
// from a password-only session (checked through the Supabase API directly, not only in the dashboard).
const OWNER = "mfa-owner-e2e@gateway.local";
const MEMBER = "mfa-member-e2e@gateway.local";
const ORG = "mfa-owner-e2e's organization"; // the personal org the sign-up trigger creates
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
const secrets: Record<string, string> = {};
let orgId = "";

async function cleanup() {
  for (const p of ["mfa-owner-e2e@", "mfa-member-e2e@"]) for (const id of await listUserIds(p)) await deleteUserAndPersonalOrgs(id);
}

async function password(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function setUp(page: Page, who: string) {
  await expect(page.getByRole("heading", { name: "Set up two-factor login" })).toBeVisible();
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  secrets[who] = ((await page.getByTestId("totp-secret").textContent()) ?? "").trim();
  expect(secrets[who]).toMatch(/^[A-Z2-7]{16,}$/);
  await page.getByLabel("6-digit code").fill(await freshCode(secrets[who]));
  await page.getByRole("button", { name: "Turn on two-factor login" }).click();
}

async function verify(page: Page, who: string) {
  await expect(page.getByRole("heading", { name: "Enter your sign-in code" })).toBeVisible();
  await page.getByLabel("6-digit code").fill(await freshCode(secrets[who]));
  await page.getByRole("button", { name: "Verify" }).click();
}

/** Password-only session straight against Supabase (no dashboard): what can it read? */
async function passwordOnlyProjects(email: string): Promise<unknown[]> {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
  const { access_token } = await t.json();
  const r = await fetch(`${SB}/rest/v1/projects?org_id=eq.${orgId}&select=id`, { headers: { apikey: PUB, Authorization: `Bearer ${access_token}` } });
  return r.json();
}

test.describe.serial("two-factor login", () => {
  test.setTimeout(150_000); // a code can be used once, so a step may wait for the next 30-second window
  test.beforeAll(async () => {
    await cleanup();
    const ownerId = await ensureUser(OWNER);
    await ensureUser(MEMBER);
    orgId = ((await rows(`org_members?user_id=eq.${ownerId}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
    const memberId = (await listUserIds("mfa-member-e2e@"))[0];
    await insertRows("org_members", { org_id: orgId, user_id: memberId, role: "developer" });
    await insertRows("projects", { org_id: orgId, name: "mfa-project" });
  });
  test.afterAll(cleanup);

  test("an owner turns on two-factor login for their own account", async ({ page }) => {
    await password(page, OWNER);
    await expect(page).toHaveURL("http://localhost:3000/"); // nothing required yet: straight in
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: "Account security" }).click();
    await expect(page.getByRole("heading", { name: "Account security" })).toBeVisible();
    await expect(page.getByRole("main")).toContainText("Off");
    await page.getByRole("link", { name: "Set up two-factor login" }).click();
    await setUp(page, OWNER);
    await expect(page).toHaveURL(/\/account$/);
    await expect(page.getByRole("main")).toContainText("On");
  });

  test("signing in again asks for the code; a wrong code is refused; then the owner requires it for the org", async ({ page }) => {
    await password(page, OWNER);
    await expect(page).toHaveURL(/\/mfa$/);
    await expect(page.getByRole("heading", { name: "Enter your sign-in code" })).toBeVisible();
    await page.getByLabel("6-digit code").fill("000000");
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "That code is not right" })).toBeVisible();
    await verify(page, OWNER);
    await expect(page).toHaveURL("http://localhost:3000/");

    await page.goto("/settings");
    const sw = page.getByRole("switch", { name: "Require two-factor login for everyone in this organization" });
    await expect(sw).toBeEnabled();
    await sw.click();
    await expect(page.getByText("Two-factor login is now required.")).toBeVisible();
    await page.goto("/audit");
    await expect(page.getByTestId("audit-row").filter({ hasText: "Required two-factor login" })).toContainText(OWNER);
  });

  test("a member without two-factor login is sent to set it up, and a password alone sees nothing through the API", async ({ page }) => {
    expect(await passwordOnlyProjects(MEMBER)).toEqual([]); // enforced by the database, not only by the dashboard
    expect(await passwordOnlyProjects(OWNER)).toEqual([]); // the owner too, until they enter a code
    await password(page, MEMBER);
    await expect(page).toHaveURL(/\/mfa$/);
    await expect(page.getByText(`${ORG} requires two-factor login`)).toBeVisible();
    await setUp(page, MEMBER);
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.context().addCookies([{ name: "gw_org", value: orgId, domain: "localhost", path: "/" }]); // the member also has a personal org
    await page.goto("/projects");
    await expect(page.getByRole("main")).toContainText("mfa-project"); // a 2FA-verified session sees the org again
  });

  for (const theme of ["light", "dark"] as const) {
    test(`the code page and the account page fit 390 px and pass axe in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
      await password(page, MEMBER);
      await expect(page.getByRole("heading", { name: "Enter your sign-in code" })).toBeVisible();
      for (const step of ["mfa", "account"]) {
        if (step === "account") { await verify(page, MEMBER); await expect(page).toHaveURL("http://localhost:3000/"); await page.goto("/account"); await expect(page.getByRole("heading", { name: "Account security" })).toBeVisible(); }
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
        const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
        expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${step} ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
      }
    });
  }
});
