import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

// Module 3.7c: the prompt editor. Create, add v2, see the diff, promote, a real gateway request uses v2, roll back.
const OWNER = "dash-owner@gateway.local";
const ORG = "Prompts UI e2e";
let orgId = "";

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

/** Sends the stored prompt from the Playground until the answer comes from `version` (label changes take up to the gateway's label TTL). */
async function sendUntilVersion(page: Page, url: string, version: number) {
  await page.goto(url);
  await page.getByLabel("Value for customer").fill("Acme");
  await page.getByLabel("Value for question").fill("Where is my order?");
  await expect(async () => {
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("prompt-version-used")).toHaveText(`Prompt version ${version}`, { timeout: 15_000 });
  }).toPass({ timeout: 60_000, intervals: [1_000, 2_000, 3_000] });
}

test.describe.serial("prompt editor", () => {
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
    await page.getByLabel("Name").fill("Prompts project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
  });

  test("create a prompt: v1 is saved and goes to production", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Prompts" }).click();
    await expect(page.getByRole("heading", { name: "Prompts", level: 1 })).toBeVisible();
    await expect(page.getByText("No prompts yet")).toBeVisible();
    await page.getByRole("button", { name: "New prompt" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Bad Name!");
    await page.getByLabel("Text of message 1").fill("You help {{customer}}.");
    await page.getByLabel("Text of message 2").fill("{{question}}");
    await expect(page.getByTestId("prompt-variables")).toContainText("{{customer}}");
    await expect(page.getByTestId("prompt-variables")).toContainText("{{question}}");
    await page.getByRole("combobox", { name: /Default model/ }).click();
    await page.getByRole("option", { name: "gpt-5-mini", exact: true }).click();
    await page.getByRole("button", { name: "Create prompt" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "lowercase letters" })).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill("support-reply");
    await page.getByRole("button", { name: "Create prompt" }).click();
    await expect(page).toHaveURL(/\/prompts\/support-reply$/);
    await expect(page.getByRole("heading", { name: "support-reply", level: 1 })).toBeVisible();
    await expect(page.locator('[data-testid="label-row"][data-label="production"]')).toHaveAttribute("data-version", "1");
    const [p] = (await rows(`prompts?org_id=eq.${orgId}&select=id,slug`)) as { id: string; slug: string }[];
    expect(p.slug).toBe("support-reply");
    const vs = (await rows(`prompt_versions?prompt_id=eq.${p.id}&select=version,default_model`)) as { version: number; default_model: string }[];
    expect(vs).toEqual([{ version: 1, default_model: "gpt-5-mini" }]);
  });

  test("new version v2 shows a diff; it is not live until promoted", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/prompts/support-reply");
    await page.getByRole("button", { name: "New version" }).click();
    await expect(page.getByLabel("Text of message 2")).toHaveValue("{{question}}"); // starts from the latest version
    await page.getByLabel("Text of message 2").fill("{{question}}\nAnswer in V2MARK style.");
    await page.getByLabel("Note (optional)").fill("shorter answers");
    await page.getByRole("button", { name: "Save new version" }).click();
    await expect(page.getByText(/Saved as v2/)).toBeVisible();
    const v2 = page.locator('[data-testid="version-row"][data-version="2"]');
    await expect(v2).toBeVisible();
    await expect(v2).toContainText("shorter answers");
    await expect(page.locator('[data-testid="label-row"][data-label="production"]')).toHaveAttribute("data-version", "1");
    await page.getByRole("button", { name: "Show v2" }).click();
    const diff = page.getByTestId("version-diff");
    await expect(diff).toContainText("Changes from v1");
    await expect(diff.locator('[data-kind="add"]')).toContainText("Answer in V2MARK style.");
    await expect(diff.locator('[data-kind="del"]')).toHaveCount(0);
  });

  test("promote v2: a real gateway request uses it; roll back to v1: requests follow", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/prompts/support-reply");
    await page.getByRole("button", { name: /Promote v2 to production/ }).click();
    await expect(page.getByText(/Label production now points at v2/)).toBeVisible();
    await expect(page.locator('[data-testid="label-row"][data-label="production"]')).toHaveAttribute("data-version", "2");
    await sendUntilVersion(page, "/playground?prompt=support-reply&label=production", 2);
    await expect(page.getByTestId("playground-text")).toContainText("V2MARK");

    await page.goto("/prompts/support-reply");
    await page.getByRole("button", { name: /Roll back to v1/ }).click();
    await expect(page.getByText(/Label production now points at v1/)).toBeVisible();
    await expect(page.locator('[data-testid="label-row"][data-label="production"]')).toHaveAttribute("data-version", "1");
    await sendUntilVersion(page, "/playground?prompt=support-reply&label=production", 1);
    await expect(page.getByTestId("playground-text")).not.toContainText("V2MARK");
    // an explicit version is always served exactly
    await sendUntilVersion(page, "/playground?prompt=support-reply&version=2", 2);
  });

  test("a second label, and the list shows labels", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/prompts/support-reply");
    await page.getByLabel("Label", { exact: true }).fill("staging");
    await page.getByRole("combobox", { name: /Version for the label/ }).click();
    await page.getByRole("option", { name: "v2", exact: true }).click();
    await page.getByRole("button", { name: "Set label" }).click();
    await expect(page.locator('[data-testid="label-row"][data-label="staging"]')).toHaveAttribute("data-version", "2");
    await page.goto("/prompts");
    const row = page.locator('[data-testid="prompt-row"][data-slug="support-reply"]');
    await expect(row).toContainText("v2");
    await expect(row).toContainText("production → v1");
    await expect(row).toContainText("staging → v2");
  });
});
