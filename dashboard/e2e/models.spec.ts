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
    const row = page.getByRole("row", { name: /GPT-5 gpt-5 · OpenAI/ });
    await expect(row).toContainText(money(1.25 * (1 + (await defaultMarkup()) / 100))); // gpt-5 costs us $1.25 per 1M input tokens
    await expect(page.getByText(/provider_model_id|ft:/)).toHaveCount(0);
  });

  test("search, capability filters, sorting and the grid view", async ({ page }) => {
    await page.goto("/models");
    await page.getByLabel("Search models").fill("gemini");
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

  test("the detail page: stats, providers with failover order, code examples, related models", async ({ page }) => {
    await page.goto("/models");
    await page.getByRole("link", { name: "GPT-5", exact: true }).click();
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
});
