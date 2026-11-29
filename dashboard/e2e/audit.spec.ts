import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";

// Phase 4 P1: the audit log page. Real rows come from the database triggers (an owner invites an analyst, the analyst joins);
// a row planted in another organization must never show; an analyst cannot open the page.
const OWNER = "audit-owner-e2e@gateway.local";
const ANALYST = "audit-analyst-e2e@gateway.local";
const FOREIGN_MARK = `foreign-org-audit-${Date.now()}`;
let foreignOrg = "";

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

async function cleanup() {
  for (const p of ["audit-owner-e2e@", "audit-analyst-e2e@"]) for (const id of await listUserIds(p)) await deleteUserAndPersonalOrgs(id);
  if (foreignOrg) await fetch(`${process.env.SUPABASE_URL!.replace(/\/$/, "")}/rest/v1/orgs?id=eq.${foreignOrg}`, {
    method: "DELETE", headers: { apikey: process.env.SUPABASE_SECRET_KEY!, Authorization: `Bearer ${process.env.SUPABASE_SECRET_KEY!}` },
  });
}

test.describe.serial("audit log", () => {
  test.beforeAll(async () => {
    await cleanup();
    await ensureUser(OWNER); // the sign-up trigger gives each user a personal organization
    await ensureUser(ANALYST);
    // another organization with an audit row that must stay invisible to OWNER (the audit_log has no FK to orgs on purpose)
    foreignOrg = (await insertRows("orgs", { name: "Audit e2e foreign" }))[0].id as string;
    await insertRows("audit_log", { org_id: foreignOrg, action: "api_key.create", target_type: "api_key", metadata: { name: FOREIGN_MARK } });
  });
  test.afterAll(cleanup);

  test("an owner sees who invited whom, never another organization's rows", async ({ page }) => {
    await signIn(page, OWNER);
    await page.goto("/members");
    await page.getByLabel("Email").fill(ANALYST);
    await page.getByRole("combobox", { name: "Role for the invited member" }).click();
    await page.getByRole("option", { name: "Analyst", exact: true }).click();
    await page.getByRole("button", { name: "Send invite" }).click();
    await expect(page.getByRole("main")).toContainText(ANALYST);

    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Audit log" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Audit log");
    const invited = page.getByTestId("audit-row").filter({ hasText: "Invited a member" });
    await expect(invited).toHaveCount(1);
    await expect(invited).toContainText(OWNER);
    await expect(invited).toContainText(ANALYST);
    await expect(page.getByRole("main")).not.toContainText(FOREIGN_MARK);

    // an old worker bookkeeping row (written before migration 20261129000001) is hidden until "Show automatic changes" is On
    const ownerId = (await listUserIds("audit-owner-e2e@"))[0];
    const org = ((await rows(`org_members?user_id=eq.${ownerId}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
    await insertRows("audit_log", { org_id: org, action: "quality_monitors.update", target_type: "quality_monitors", target_id: "00000000-0000-4000-8000-000000000001" });
    await page.reload();
    await expect(page.getByTestId("audit-row").filter({ hasText: "Changed a quality monitor" })).toHaveCount(0);
    await expect(page.getByText("Off", { exact: true })).toBeVisible();
    await page.getByRole("switch", { name: "Show automatic changes" }).click();
    await expect(page).toHaveURL(/auto=1/);
    await expect(page.getByTestId("audit-row").filter({ hasText: "Changed a quality monitor" })).toHaveCount(1);
    await expect(page.getByText("On", { exact: true })).toBeVisible();

    // filters: an area with no entries shows the empty state
    await page.getByRole("combobox", { name: "Area" }).click();
    await page.getByRole("option", { name: "API keys", exact: true }).click();
    await expect(page).toHaveURL(/area=keys/);
    await expect(page.getByText("No entries for these filters.")).toBeVisible();
  });

  test("an analyst cannot open the audit log; after they join, the owner sees it", async ({ page }) => {
    await signIn(page, ANALYST); // joins the invited organization on sign-in
    const owned = (await rows(`org_members?user_id=eq.${(await listUserIds("audit-owner-e2e@"))[0]}&role=eq.owner&select=org_id`))[0] as { org_id: string };
    await page.context().addCookies([{ name: "gw_org", value: owned.org_id, domain: "localhost", path: "/" }]);
    await page.goto("/audit");
    await expect(page).toHaveURL("http://localhost:3000/");
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Audit log" })).toHaveCount(0);

    await page.context().clearCookies();
    await signIn(page, OWNER);
    await page.goto("/audit");
    const joined = page.getByTestId("audit-row").filter({ hasText: "Joined the organization" });
    await expect(joined).toHaveCount(1);
    await expect(joined).toContainText(ANALYST);
  });

  for (const theme of ["light", "dark"] as const) {
    test(`fits a 390 px screen and passes axe in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
      await signIn(page, OWNER);
      await page.goto("/audit");
      await expect(page.getByTestId("audit-row").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
    });
  }
});
