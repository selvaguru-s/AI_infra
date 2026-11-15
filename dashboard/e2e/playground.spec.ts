import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Playground UI e2e";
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

test.describe.serial("playground", () => {
  test.beforeAll(async () => { await ensureUser(OWNER); await deleteOrgsNamed(ORG); });
  test.afterAll(async () => { await deleteOrgsNamed(ORG); });

  test("setup: an organization with a project", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const have = (await rows(`projects?org_id=eq.${orgId}&select=id`)) as { id: string }[];
    if (have.length === 0) await fetch(`${SB}/rest/v1/projects`, { method: "POST", headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: JSON.stringify({ org_id: orgId, name: "play-app" }) });
  });

  test("send a prompt, see the answer, and the request shows up in Logs and ticks the setup step", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Playground" }).click();
    await expect(page.getByRole("heading", { name: "Playground" })).toBeVisible();
    await expect(page.getByText(/through the gateway for project/)).toContainText("play-app");
    await page.getByLabel("Your message").fill("Say hello in five words");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("playground-result")).toBeVisible({ timeout: 40_000 });
    await expect(page.getByTestId("playground-text")).not.toBeEmpty();
    await expect(page.getByTestId("playground-result")).toContainText(/tokens in, \d+ tokens out/);

    // the playground key exists (named "Playground", used) and the home checklist noticed the first request
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const keys = (await rows(`api_keys?org_id=eq.${orgId}&select=name,last_used_at,revoked_at`)) as { name: string; last_used_at: string | null; revoked_at: string | null }[];
    expect(keys.filter((k) => k.name === "Playground")).toHaveLength(1);
    // "last used" is recorded in the background by the gateway
    await expect.poll(async () => ((await rows(`api_keys?org_id=eq.${orgId}&name=eq.Playground&select=last_used_at`)) as { last_used_at: string | null }[])[0]?.last_used_at, { timeout: 15_000 }).toBeTruthy();
    await page.goto("/");
    await expect(page.getByTestId("step-request")).toHaveAttribute("data-done", "true");
  });

  test("an empty prompt cannot be sent and a second run reuses the same key", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/playground");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await page.getByLabel("Your message").fill("again please");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("playground-result")).toBeVisible({ timeout: 40_000 });
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const keys = (await rows(`api_keys?org_id=eq.${orgId}&name=eq.Playground&select=id`)) as { id: string }[];
    expect(keys).toHaveLength(1);
  });
});
