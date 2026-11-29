import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Home UI e2e";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;

async function signInToOrg(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  const orgBtn = page.getByRole("combobox", { name: /Organization/ });
  if (!(await orgBtn.isVisible({ timeout: 15_000 }).catch(() => false))) await page.reload();
  await orgBtn.click();
  await page.getByRole("option", { name: ORG, exact: true }).click();
  await expect(page.getByRole("combobox", { name: /Organization/ })).toContainText(ORG);
}

test.describe.serial("home: guided setup and grouped menu", () => {
  test.beforeAll(async () => { await ensureUser(OWNER); await deleteOrgsNamed(ORG); });
  test.afterAll(async () => { await deleteOrgsNamed(ORG); });

  test("a new organization starts at step 1 and the menu is grouped", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);

    await page.goto("/");
    await expect(page.getByRole("heading", { name: ORG })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Get started/ })).toBeVisible();   // Home only has the button; the steps live on their own page
    await expect(page.getByTestId("step-project")).toHaveCount(0);
    await page.getByRole("link", { name: /^Get started/ }).click();
    await expect(page).toHaveURL(/\/get-started/);
    await expect(page.getByRole("heading", { name: "Get started", level: 1 })).toBeVisible();
    await expect(page.getByText(/1 of 4 steps done\. Next: create a project\./)).toBeVisible();
    await expect(page.getByTestId("step-project")).toHaveAttribute("data-done", "false");
    await expect(page.getByTestId("step-key")).toHaveAttribute("data-done", "false");
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Main" });
    for (const h of ["Build", "Monitor", "Account"]) await expect(nav.getByText(h, { exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  });

  test("steps tick themselves as things get done, and the next step is pointed out", async ({ page }) => {
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await fetch(`${SB}/rest/v1/projects`, { method: "POST", headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: JSON.stringify({ org_id: orgId, name: "first-app" }) });
    await signInToOrg(page);
    await page.goto("/get-started");
    await expect(page.getByTestId("step-project")).toHaveAttribute("data-done", "true");
    await expect(page.getByText(/2 of 4 steps done\. Next: create an API key\./)).toBeVisible();
    await page.getByTestId("step-key").getByRole("link", { name: /Create a key/ }).click();
    await expect(page).toHaveURL(/\/keys/);
  });
});
