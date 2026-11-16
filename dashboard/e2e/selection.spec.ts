import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

// Module 3.3d: Agents, Model rules, default models and "Why this model?" against the real gateway.
// Accept: lock an agent in the UI -> a request asking for another model uses the agent's model, and the tester shows the
// same reason as the response header.
const OWNER = "dash-owner@gateway.local";
const ORG = "Selection UI e2e";
const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8086";
let secret = "";
let orgId = "";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

async function signInToOrg(page: Page) {
  await signIn(page);
  const orgBtn = page.getByRole("combobox", { name: /Organization/ });
  if (!(await orgBtn.isVisible({ timeout: 15_000 }).catch(() => false))) await page.reload();
  await orgBtn.click();
  await page.getByRole("option", { name: ORG, exact: true }).click();
  await expect(page.getByRole("combobox", { name: /Organization/ })).toContainText(ORG);
}

async function chat(model: string) {
  const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "[[mock:words=2]] hi" }] }),
  });
  return { status: res.status, used: res.headers.get("x-model-used"), reason: res.headers.get("x-selection-reason"), agent: res.headers.get("x-agent") };
}

async function pick(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function explain(page: Page, model: string, key: string) {
  await page.getByLabel("Model in the request").fill(model);
  await pick(page, "API key", key);
  await page.getByRole("button", { name: "Explain" }).click();
  await expect(page.getByTestId("explanation")).toBeVisible();
}

test.describe.serial("agents, rules, defaults and Why this model?", () => {
  test.beforeAll(async () => {
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
  });

  test("setup: an org, a project and an API key", async ({ page }) => {
    await signIn(page);
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Selection project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "API keys" }).click();
    await expect(page.getByRole("heading", { name: "API keys" })).toBeVisible();
    await page.getByRole("button", { name: "Create key" }).first().click();
    await page.getByLabel("Name", { exact: true }).fill("support-app");
    await page.getByRole("button", { name: "Create key" }).last().click();
    const input = page.getByRole("textbox", { name: "API key" });
    await expect(input).toBeVisible();
    secret = await input.inputValue();
    expect(secret).toMatch(/^gw_live_[0-9a-f]{48}$/);
  });

  test("a locked agent on the key replaces the model in the code", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Agents" }).click();
    await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
    await expect(page.getByText("No agents yet")).toBeVisible();
    await page.getByRole("button", { name: "New agent" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name", { exact: true }).fill("support-bot");
    await pick(page, "Model", "claude-haiku-5-5");
    await dlg.getByRole("switch", { name: /Lock/ }).click();
    await dlg.getByRole("button", { name: /API keys that use this agent/ }).click();
    await page.getByRole("option", { name: /support-app/ }).click();
    await page.keyboard.press("Escape");
    await dlg.getByRole("button", { name: "Create agent" }).click();
    await expect(page.getByText("Agent created.")).toBeVisible();
    const row = page.locator('[data-testid="agent-row"][data-agent="support-bot"]');
    await expect(row).toContainText("claude-haiku-5-5");
    await expect(row).toContainText("Locked");
    await expect(row).toContainText("support-app");
    expect(await rows(`model_profiles?org_id=eq.${orgId}&select=name,mode,fixed_model,locked`)).toEqual([{ name: "support-bot", mode: "specific", fixed_model: "claude-haiku-5-5", locked: true }]);

    // the first request with this key loads its settings fresh: the agent is applied
    const r = await chat("gpt-5-mini");
    expect(r).toEqual({ status: 200, used: "claude-haiku-5-5", reason: "agent support-bot is locked", agent: "support-bot" });

    // "Why this model?" for the same key and model gives the same reason as the response header
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Model rules" }).click();
    await expect(page.getByRole("heading", { name: "Model rules" })).toBeVisible();
    await explain(page, "gpt-5-mini", "support-app (" + secret.slice(0, 12) + "…)");
    await expect(page.getByTestId("explain-model")).toHaveText("claude-haiku-5-5");
    await expect(page.getByTestId("explain-reason")).toHaveText(r.reason!);
  });

  test("a project rule and the project default, explained", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/rules");
    await expect(page.getByRole("heading", { name: "Model rules" })).toBeVisible();
    await page.getByRole("button", { name: "New rule" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("When code asks for").fill("gpt-4o*");
    await pick(page, "Model to use", "gpt-5-mini");
    await dlg.getByRole("button", { name: "Create rule" }).click();
    await expect(page.getByText(/Rule created/)).toBeVisible();
    await expect(page.locator('[data-testid="rule-row"][data-pattern="gpt-4o*"]')).toContainText("Project Selection project");

    await explain(page, "gpt-4o-mini", "Any key (project only)");
    await expect(page.getByTestId("explain-model")).toHaveText("gpt-5-mini");
    await expect(page.getByTestId("explain-reason")).toHaveText(/^rule [0-9a-f]{8}$/);

    // unknown model: the tester shows the same 404 a request would get
    await explain(page, "gpt-9000", "Any key (project only)");
    await expect(page.getByTestId("explain-error")).toContainText("does not exist");

    // default models in Settings
    await page.goto("/settings");
    await expect(page.getByRole("button", { name: "Save default models" })).toBeVisible();
    await pick(page, "Project default (Selection project)", "gpt-5");
    await page.getByRole("button", { name: "Save default models" }).click();
    await expect(page.getByText(/Default models saved/)).toBeVisible();
    await page.goto("/rules");
    await explain(page, "default", "Any key (project only)");
    await expect(page.getByTestId("explain-model")).toHaveText("gpt-5");
    await expect(page.getByTestId("explain-reason")).toHaveText("project default");
  });
});
