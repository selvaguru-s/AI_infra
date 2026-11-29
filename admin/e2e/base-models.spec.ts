import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Operator: Base models (Phase 5 F7). Needs the dev stack. Creates ONE throwaway model through the UI and removes it (and its history) afterwards;
// the four seeded placeholders are only read (and one switch attempt that the database refuses).
const OPERATOR = "e2e-basemodels-operator@gateway.local";
const CUSTOMER = "e2e-basemodels-customer@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY!;
const REPO = "e2e-acme/Tiny-1B";
let operatorId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function cleanup() {
  const m = (await rows(`tunable_base_models?hf_repo=eq.${encodeURIComponent(REPO)}&select=id`))[0] as { id: string } | undefined;
  if (m) {
    await svc("DELETE", `tunable_base_model_changes?model_id=eq.${m.id}`);
    await svc("DELETE", `tunable_base_models?id=eq.${m.id}`);
  }
}
/** What a signed-in CUSTOMER gets from the public function. */
async function customerView(): Promise<Record<string, unknown>[]> {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: CUSTOMER, password: PASSWORD }) });
  const token = (await t.json()).access_token as string;
  const r = await fetch(`${SB}/rest/v1/rpc/tunable_base_models`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}" });
  return (await r.json()) as Record<string, unknown>[];
}
async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
  await page.getByRole("link", { name: "Base models", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Base models", exact: true })).toBeVisible();
}
async function axeClean(page: Page, where: string) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
    await page.waitForTimeout(500);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${where} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}
const row = (page: Page, repo: string) => page.locator(`[data-testid=base-model-row][data-repo="${repo}"]`);

test.beforeAll(async () => {
  operatorId = await ensureUser(OPERATOR);
  await ensureUser(CUSTOMER);
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
  await cleanup();
  await svc("POST", "platform_admins", { user_id: operatorId });
});
test.afterAll(async () => {
  await cleanup();
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
});

test.describe.serial("operator: base models", () => {
  test("the placeholders are listed switched off with their licence not confirmed; the page passes axe", async ({ page }) => {
    await signIn(page);
    for (const repo of ["meta-llama/Llama-3.2-3B-Instruct", "Qwen/Qwen2.5-7B-Instruct", "mistralai/Mistral-7B-Instruct-v0.3", "microsoft/Phi-3.5-mini-instruct"]) {
      const r = row(page, repo);
      await expect(r).toBeVisible();
      await expect(r).toContainText("Not confirmed");
      await expect(r.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      await expect(r).toContainText("Off");
    }
    await axeClean(page, "list");
  });

  test("a model with an unconfirmed licence cannot be switched on: the reason is in plain words, the switch stays off", async ({ page }) => {
    await signIn(page);
    const r = row(page, "Qwen/Qwen2.5-7B-Instruct");
    await r.getByRole("switch").click();
    await expect(page.getByRole("alert").filter({ hasText: "confirm the licence before switching this model on" })).toBeVisible();
    await expect(r.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect((await customerView()).some((m) => m.hf_repo === "Qwen/Qwen2.5-7B-Instruct")).toBe(false);
  });

  test("add a model: mistakes show inside the dialog; with a licence it can be switched on, customers see it (without notes), then off", async ({ page }) => {
    await signIn(page);
    await page.getByRole("button", { name: "Add a model" }).click();
    const dlg = page.getByRole("dialog", { name: "Add a base model" });
    await dlg.getByLabel("Hugging Face name").fill("no spaces/allowed here");
    await dlg.getByLabel("Display name").fill("Tiny 1B");
    await dlg.getByRole("button", { name: "Save model" }).click();
    await expect(dlg.getByRole("alert")).toContainText("Hugging Face name looks like");
    await dlg.getByLabel("Hugging Face name").fill(REPO);
    await dlg.getByLabel("Parameters (billions)").fill("1.1");
    await dlg.getByLabel("Context (tokens)").fill("4096");
    await dlg.getByLabel(/Good for/).fill("qa, support");
    await dlg.getByLabel("Licence name").fill("Apache-2.0");
    await dlg.getByLabel(/Link to the licence text/).fill("https://example.com/license");
    await dlg.getByRole("button", { name: "Today" }).click();
    await dlg.getByLabel("Training, USD per 1,000 examples").fill("2.5");
    await dlg.getByLabel("Input, USD per 1M tokens").fill("0.2");
    await dlg.getByLabel("Output, USD per 1M tokens").fill("0.4");
    await dlg.getByLabel(/Your notes/).fill("internal only");
    await dlg.getByRole("button", { name: "Save model" }).click();
    await expect(dlg).toBeHidden();
    const r = row(page, REPO);
    await expect(r).toContainText("Tiny 1B");
    await expect(r).toContainText("1.1B");
    await expect(r).toContainText("Confirmed");
    await expect(r).toContainText("$2.50");
    await expect(r.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect((await customerView()).some((m) => m.hf_repo === REPO)).toBe(false); // off: invisible to customers

    await r.getByRole("switch").click();
    await expect(r.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    await expect(r).toContainText("On");
    const seen = (await customerView()).find((m) => m.hf_repo === REPO);
    expect(seen).toBeTruthy();
    expect(seen).toMatchObject({ display_name: "Tiny 1B", license: "Apache-2.0", input_price_per_1m: 0.2 });
    expect("notes" in seen!).toBe(false);
    expect("license_checked_at" in seen!).toBe(false);
    await expect(page.getByTestId("base-model-history")).toContainText("Tiny 1B switched on by e2e-basemodels-operator@gateway.local");

    await r.getByRole("switch").click();
    await expect(r.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect((await customerView()).some((m) => m.hf_repo === REPO)).toBe(false);
    await expect(page.getByTestId("base-model-history")).toContainText("Tiny 1B switched off");
  });

  test("edit saves the whole model; the dialog and the list pass axe in light, dark and at 390 px", async ({ page }) => {
    await signIn(page);
    const r = row(page, REPO);
    await r.getByRole("button", { name: "Edit Tiny 1B" }).click();
    const dlg = page.getByRole("dialog", { name: "Edit base model" });
    await dlg.getByLabel("Display name").fill("Tiny 1B v2");
    await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "dialog");
    await dlg.getByRole("button", { name: "Save model" }).click();
    await expect(dlg).toBeHidden();
    await expect(row(page, REPO)).toContainText("Tiny 1B v2");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await axeClean(page, "390px");
  });
});
