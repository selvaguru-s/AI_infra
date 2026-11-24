import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const money = (n: number) => `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;
let ownerOrg = "";

async function svc(method: string, path: string, body?: unknown) {
  await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
}
async function defaultMarkup() {
  return Number(((await rows("billing_settings?select=default_markup_pct"))[0] as { default_markup_pct: number }).default_markup_pct);
}
async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

test.describe.serial("models catalog", () => {
  test.beforeAll(async () => {
    const uid = await ensureUser(OWNER);
    ownerOrg = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id&order=created_at&limit=1`))[0] as { org_id: string }).org_id;
  });
  test.afterAll(async () => { await svc("PATCH", `org_billing?org_id=eq.${ownerOrg}`, { markup_pct: null }); });

  test("signed out: anyone can browse models with prices that include the platform markup", async ({ page }) => {
    const res = await page.goto("/models");
    expect(page.url()).toContain("/models"); // not sent to the login page
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1, name: "Models" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();
    const price = money(1.25 * (1 + (await defaultMarkup()) / 100)); // gpt-5 costs us $1.25 per 1M input tokens
    await expect(page.locator('[data-offer="azure-openai/gpt-5"]')).toContainText(price); // the default view: one row per provider offer
    await page.getByRole("radio", { name: "By model" }).click();
    await expect(page.getByRole("row", { name: /GPT-5 gpt-5 · OpenAI/ })).toContainText(price);
    await expect(page.getByText(/provider_model_id|ft:/)).toHaveCount(0);
  });

  test("search, capability filters, sorting and the grid view", async ({ page }) => {
    await page.goto("/models");
    await page.getByRole("radio", { name: "By model" }).click();
    await page.getByLabel("Search models").fill("muse");
    await expect(page.getByText(/^2 models/)).toBeVisible();
    await page.getByLabel("Search models").fill("");
    await page.getByRole("radio", { name: "Embeddings" }).or(page.getByRole("button", { name: "Embeddings" })).first().click();
    await expect(page.getByText(/^1 model ·/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Text Embedding 3 Small" })).toBeVisible();
    await page.getByRole("radio", { name: "Embeddings" }).or(page.getByRole("button", { name: "Embeddings" })).first().click();
    await page.getByRole("combobox", { name: "Sort by" }).click();
    await page.getByRole("option", { name: "Context size" }).click();
    await expect(page.getByRole("row").nth(1)).toContainText("1.05M"); // the largest context window first
    await page.getByRole("radio", { name: "Grid view" }).click();
    await expect(page.getByRole("link", { name: /GPT-5 mini/ })).toBeVisible();
  });

  // PARKED (Azure-only plan, Z0): checks the provider failover order, which needs a model with two providers (OpenAI direct is off). A1 added the second Azure resource (see tests/e2e/a1_fixture.py); the Playwright version waits for the models page rewrite in module C4.
  test.fixme("the detail page: stats, providers with failover order, code examples, related models", async ({ page }) => {
    await page.goto("/models");
    await page.getByRole("link", { name: "GPT-5", exact: true }).first().click();
    await expect(page).toHaveURL(/\/models\/gpt-5$/);
    await expect(page.getByRole("heading", { level: 1, name: "GPT-5" })).toBeVisible();
    await expect(page.getByTestId("model-id")).toHaveText("gpt-5");
    const providers = page.getByRole("region", { name: "Providers" });
    await expect(providers.getByRole("row", { name: /^Azure OpenAI tried first/ })).toBeVisible(); // Azure is the main provider
    await expect(providers.getByRole("row", { name: /^OpenAI fallback #1/ })).toBeVisible();
    const code = page.getByRole("region", { name: "Use it in your code" });
    await expect(code.getByText(/"model": "gpt-5"/)).toBeVisible();
    await code.getByRole("tab", { name: "Python" }).click();
    await expect(code.getByText(/from openai import OpenAI/)).toBeVisible();
    await expect(page.getByRole("region", { name: "More OpenAI models" }).getByRole("link", { name: /GPT-5 mini/ })).toBeVisible();
    await expect(page.getByRole("region", { name: "Your usage" })).toHaveCount(0); // signed out
    expect((await page.goto("/models/no-such-model"))?.status()).toBe(404);
  });

  test("signed in: prices use the organization's own markup, usage shows, and Try in Playground preselects the model", async ({ page }) => {
    await svc("PATCH", `org_billing?org_id=eq.${ownerOrg}`, { markup_pct: 50 });
    await signIn(page);
    await page.goto("/models/gpt-5");
    await expect(page.getByRole("link", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Providers" }).getByRole("row", { name: /^Azure OpenAI tried first/ })).toContainText("$1.88"); // $1.25 + 50%
    await expect(page.getByRole("region", { name: "Your usage" })).toBeVisible();
    await page.getByRole("link", { name: "Try in Playground" }).click();
    await expect(page).toHaveURL(/\/playground\?model=gpt-5/);
    await expect(page.getByRole("heading", { name: "Playground" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Model/ }).or(page.getByRole("combobox", { name: /Model/ })).first()).toContainText("GPT-5");
  });

  test("Azure details: lifecycle, version, token split, modalities, knowledge cutoff and unverified prices", async ({ page }) => {
    await page.goto("/models/gpt-5");
    await expect(page.getByText("Generally available", { exact: true })).toBeVisible();
    await expect(page.getByText("Version 2025-08-07")).toBeVisible();
    await expect(page.getByText("272K input · 128K output")).toBeVisible();
    await expect(page.getByText("Sep 2024")).toBeVisible(); // knowledge cutoff
    await expect(page.getByText("Text, Image")).toBeVisible(); // input types
    await expect(page.getByText(/Price not verified/)).toHaveCount(0); // list prices
    await page.goto("/models/gpt-6-sol");
    await expect(page.getByRole("heading", { level: 1, name: "GPT-6 Sol" })).toBeVisible();
    await expect(page.getByText("Preview", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Providers" }).getByText("Price not verified")).toBeVisible();
    await expect(page.getByText(/are placeholders until they are checked/)).toBeVisible();
    await page.goto("/models");
    await page.getByRole("combobox", { name: "Availability" }).click();
    await page.getByRole("option", { name: "Preview", exact: true }).click();
    await expect(page.getByRole("link", { name: "GPT-6 Sol" })).toBeVisible();
    await expect(page.getByRole("link", { name: "GPT-5", exact: true })).toHaveCount(0);
  });

  // PARKED (Azure-only plan, Z0): needs offers from OpenAI, Anthropic and Bedrock (all switched off). Rewrite for several Azure resources in module C4.
  test.fixme("by provider offer: one row per provider with its own price, filters, sorting, paging, copy", async ({ page, context }) => {
    test.setTimeout(120_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/models");
    await expect(page.getByRole("radio", { name: "By provider offer" })).toBeChecked();
    // the same model appears once per provider, each with that provider's name and the name that picks it
    for (const [id, name] of [["azure-openai/gpt-5", "Azure OpenAI"], ["openai/gpt-5", "OpenAI"], ["anthropic/claude-sonnet-5-5", "Anthropic"], ["bedrock/claude-sonnet-5-5", "Amazon Bedrock"], ["bedrock/amazon-nova-pro", "Amazon Bedrock"]] as const) {
      await page.getByLabel("Search models").fill(id.split("/")[1]);
      const row = page.locator(`[data-offer="${id}"]`);
      await expect(row).toBeVisible();
      await expect(row).toContainText(name);
      await expect(row).toContainText(id);
    }
    await page.getByLabel("Search models").fill("gpt-5");
    await expect(page.locator('[data-offer="azure-openai/gpt-5"]')).toContainText("tried first");
    await expect(page.locator('[data-offer="openai/gpt-5"]')).toContainText("fallback #1");
    // a model offered by only one provider has only one row
    await page.getByLabel("Search models").fill("amazon-nova-pro");
    await expect(page.locator("[data-offer]")).toHaveCount(1);

    // stats and the provider filter
    await page.getByLabel("Search models").fill("");
    const stats = page.getByRole("group", { name: "Catalog totals" }).or(page.locator('dl[aria-label="Catalog totals"]'));
    await expect(stats).toContainText("Offers");
    await page.getByRole("combobox", { name: "Provider" }).click();
    await page.getByRole("option", { name: "Amazon Bedrock" }).click();
    const bedrockRows = await page.locator("[data-offer]").evaluateAll((els) => els.map((e) => e.getAttribute("data-offer")!));
    expect(bedrockRows.length).toBeGreaterThanOrEqual(10);
    expect(bedrockRows.every((r) => r.startsWith("bedrock/"))).toBe(true);
    await page.getByRole("combobox", { name: "Provider" }).click();
    await page.getByRole("option", { name: "All providers" }).click();

    // sorting by input price: the cheapest offer first
    await page.getByRole("combobox", { name: "Sort by" }).click();
    await page.getByRole("option", { name: "Input price" }).click();
    const prices = await page.locator("[data-offer]").evaluateAll((els) => els.map((e) => Number((e.querySelectorAll("td")[2].textContent ?? "").replace(/[^0-9.]/g, ""))));
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    await page.getByRole("combobox", { name: "Sort by" }).click();
    await page.getByRole("option", { name: "Model" }).click();

    // paging: 50 offers a page
    const total = ((await rows("model_routes?enabled=eq.true&select=id,models!inner(owner_org_id,enabled)&models.owner_org_id=is.null&models.enabled=eq.true&limit=2000")) as unknown[]).length;
    const pages = Math.max(1, Math.ceil(total / 50));
    if (pages > 1) {
      await expect(page.getByText(new RegExp(`Page 1 of ${pages}`))).toBeVisible();
      await expect(page.locator("[data-offer]")).toHaveCount(50);
      const first = await page.locator("[data-offer]").first().getAttribute("data-offer");
      await page.getByRole("button", { name: "Next page" }).click();
      await expect(page.getByText(new RegExp(`Page 2 of ${pages}`))).toBeVisible();
      expect(await page.locator("[data-offer]").first().getAttribute("data-offer")).not.toBe(first);
      await expect(page.getByRole("button", { name: "Page 2" })).toHaveAttribute("aria-current", "page");
      await page.getByRole("button", { name: "Previous page" }).click();
      await expect(page.getByText(new RegExp(`Page 1 of ${pages}`))).toBeVisible();
    }

    // copy: the name that picks this provider ends up on the clipboard
    await page.getByLabel("Search models").fill("claude-sonnet-5-5");
    await page.getByRole("button", { name: /^Copy bedrock\/claude-sonnet-5-5/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("bedrock/claude-sonnet-5-5");

    // the model's own page lists the same names
    await page.goto("/models/claude-sonnet-5-5");
    const providers = page.getByRole("region", { name: "Providers" });
    await expect(providers.getByRole("row", { name: /^Anthropic tried first/ })).toContainText("anthropic/claude-sonnet-5-5");
    await expect(providers.getByRole("row", { name: /^Amazon Bedrock fallback #1/ })).toContainText("bedrock/claude-sonnet-5-5");
    await expect(providers.getByRole("button", { name: /^Copy bedrock\/claude-sonnet-5-5/ })).toBeVisible();
  });

  test("the offers list is accessible in light and dark and fits a phone", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/models");
    await expect(page.locator("[data-offer]").first()).toBeVisible();
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
      await page.waitForTimeout(500); // colours transition between themes: scan the settled page
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator("[data-offer]").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
