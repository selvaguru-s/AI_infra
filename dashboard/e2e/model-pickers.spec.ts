import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

// The model pickers offer only models that can be called (a deployed, switched-on route), not the imported Foundry models that have no
// deployment yet (Kimi-K2.5 and Kimi-K2.6 are imported and undeployed; GPT-5 mini is served). A saved choice is never dropped.
const OWNER = "dash-owner@gateway.local";
const IMPORTED = /Kimi-K2\.5|Kimi-K2\.6/;

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

test.beforeAll(async () => { await ensureUser(OWNER); });

test("settings: the default model list offers GPT-5 mini and not an undeployed imported model", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings");
  await page.getByRole("combobox", { name: /Organization default/ }).click();
  await expect(page.getByRole("option", { name: "gpt-5-mini", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: IMPORTED })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("keys: the allowed-models list offers callable models (chat and embeddings) and not an undeployed imported one", async ({ page }) => {
  await signIn(page);
  await page.goto("/keys");
  await page.getByRole("button", { name: "Create key", exact: true }).first().click();
  await page.getByRole("button", { name: /^Allowed models:/ }).click();
  await expect(page.getByRole("option", { name: /\(gpt-5-mini\)/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /\(text-embedding-3-small\)/ })).toBeVisible(); // a served embeddings model is allowed in a key allowlist
  await expect(page.getByRole("option", { name: /\(kimi-k2\.5\)|\(kimi-k2\.6\)/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("quality monitors: the judge model list offers only callable models", async ({ page }) => {
  await signIn(page);
  await page.goto("/quality");
  await page.getByRole("button", { name: /New monitor|Add monitor|Create monitor/ }).first().click();
  await page.getByRole("combobox", { name: /Judge model/ }).click();
  await expect(page.getByRole("option", { name: "gpt-5-mini", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: IMPORTED })).toHaveCount(0);
  await page.keyboard.press("Escape");
});
