import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Phase 5 F8: the own-model wizard, the request page and the list. Works on its OWN project ("pw-own-model"); the base models, the dataset and the
// operator are created here and removed afterwards. The operator quotes through the real database function.
const OWNER = "dash-owner@gateway.local";
const OPERATOR = "pw-own-model-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY!;
let org = "";
let project = "";
let opId = "";
let datasetId = "";

async function operatorRpc(fn: string, body: unknown) {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: OPERATOR, password: PASSWORD }) });
  const token = (await t.json()).access_token as string;
  const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function wipe() {
  await deleteRows(`own_model_requests?project_id=eq.${project}`);
  await deleteRows(`datasets?project_id=eq.${project}`);
  await deleteRows("tunable_base_models?hf_repo=like.pw-om/*");
  if (opId) await deleteRows(`platform_admins?user_id=eq.${opId}`);
}

test.beforeAll(async () => {
  const uid = await ensureUser(OWNER);
  opId = await ensureUser(OPERATOR);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-own-model&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-own-model" }))[0].id as string);
  await wipe();
  const lic = { license: "MIT", license_url: "https://example.com/license", license_checked_at: "2026-11-26", enabled: true };
  await insertRows("tunable_base_models", [
    { hf_repo: "pw-om/Tiny-1B", display_name: "PW Tiny 1B", params_b: 1.5, context_length: 8192, good_for: ["support"], min_examples: 3, max_examples: 100, train_price_usd_per_1k: 2, ...lic },
    { hf_repo: "pw-om/Large-27B", display_name: "PW Large 27B", params_b: 27, context_length: 8192, good_for: [], min_examples: 3, max_examples: 100, train_price_usd_per_1k: 9, ...lic },
    { hf_repo: "pw-om/Hungry-7B", display_name: "PW Hungry 7B", params_b: 7, context_length: 8192, good_for: [], min_examples: 1000, max_examples: 5000, train_price_usd_per_1k: 4, ...lic },
  ]);
  const ds = (await insertRows("datasets", { org_id: org, project_id: project, name: "pw-train", purpose: "training",
    report: { read: 8, kept: 8, train: 6, held_out: 2, removed: {}, tokens: { p50: 100, p95: 800, total: 800 }, use_cases: { support: 8 }, models: { "gpt-5-mini": 8 }, avg_score: null, scored: 0, warnings: [] } }))[0];
  datasetId = ds.id as string;
  await insertRows("dataset_items", [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ org_id: org, dataset_id: datasetId, input_messages: [{ role: "user", content: `question ${i}` }], original_answer: `a${i}`, expected_answer: `a${i}`, held_out: i > 6 })));
  await insertRows("platform_admins", { user_id: opId });
});
test.afterAll(async () => { if (project) await wipe(); });

async function open(page: Page, path: string, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.context().addCookies([{ name: "gw_project", value: project, url: "http://localhost:3000" }, { name: "gw_org", value: org, url: "http://localhost:3000" }]);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.goto(path);
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const option = (page: Page, name: string) => page.getByTestId("base-model-option").filter({ hasText: name });

test.describe.serial("own models", () => {
  test("the list starts empty and explains what to do", async ({ page }) => {
    await open(page, "/own-models");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Own models");
    await expect(page.getByText("No requests yet.")).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
  });

  test("the wizard recommends a model for the goal, explains the ones that do not fit, and sends the request", async ({ page }) => {
    await open(page, "/own-models/new");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Ask for an own model");
    await expect(page.getByRole("radio", { name: /pw-train v1/ })).toBeChecked();
    await expect(page.getByText("6 for training, 2 held back for testing")).toBeVisible();
    // cheaper: the small model made for support is recommended
    await expect(option(page, "PW Tiny 1B").getByText("Recommended")).toBeVisible();
    await expect(option(page, "PW Tiny 1B")).toContainText("made for support");
    await expect(option(page, "PW Large 27B").getByText("Recommended")).toHaveCount(0);
    // the one that needs more examples is shown with its reason and cannot be chosen
    const hungry = option(page, "PW Hungry 7B");
    await expect(hungry).toContainText("Does not fit: needs at least 1,000 training examples, your dataset has 6");
    await expect(hungry.getByRole("radio")).toBeDisabled();
    // better: the recommendation moves to the large model
    await page.getByRole("radio", { name: /Better/ }).check();
    await expect(option(page, "PW Large 27B").getByText("Recommended")).toBeVisible();
    await expect(option(page, "PW Tiny 1B").getByText("Recommended")).toHaveCount(0);
    expect(await axeSerious(page)).toEqual([]);
    // a bad name is explained on the page and nothing is sent
    await page.getByLabel("Name of your model").fill("Bad Name!");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.locator("[data-slot=alert-root]")).toContainText("lowercase letters");
    await page.getByLabel("Name of your model").fill("pw-support-bot");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page).toHaveURL(/\/own-models\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("pw-support-bot");
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    await expect(page.getByTestId("history")).toContainText("You: Waiting for a price");
    await expect(page.getByText("PW Large 27B")).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
  });

  test("the dataset was locked by the request", async ({ page }) => {
    await open(page, `/datasets/${datasetId}`);
    await expect(page.getByTestId("frozen-note")).toBeVisible();
  });

  test("the operator's price appears; the customer accepts it; cancelling is gone once training starts", async ({ page }) => {
    await open(page, "/own-models");
    await expect(page.getByTestId("own-model-row")).toHaveCount(1);
    await page.getByRole("link", { name: "pw-support-bot" }).click();
    await expect(page).toHaveURL(/\/own-models\/[0-9a-f-]{36}$/);
    const id = page.url().split("/").pop()!;
    await operatorRpc("platform_own_model_quote", { p_request: id, p_train: 100, p_input: 0.4, p_output: 1.2, p_note: "Fixed price for this dataset." });
    await page.reload();
    await expect(page.getByTestId("request-status")).toHaveText("Price ready");
    const quote = page.getByTestId("quote-card");
    await expect(quote).toContainText("Training $100.00 once, then $0.40 per 1M input tokens and $1.20 per 1M output tokens.");
    await expect(quote).toContainText("Fixed price for this dataset.");
    await quote.getByRole("button", { name: "Accept this price" }).click();
    const dlg = page.getByRole("dialog", { name: "Accept this price?" });
    await expect(dlg).toContainText("ask us to start training");
    await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    expect(await axeSerious(page)).toEqual([]);
    await dlg.getByRole("button", { name: "Accept price" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Accepted");
    await expect(page.getByTestId("timeline").locator("[data-state=done]")).toHaveCount(2);
    await expect(page.getByTestId("history")).toContainText("You: Accepted");
    await operatorRpc("platform_own_model_move", { p_request: id, p_to: "training" });
    await page.reload();
    await expect(page.getByTestId("request-status")).toHaveText("Training");
    await expect(page.getByRole("button", { name: "Cancel request" })).toHaveCount(0);
    await expect(page.getByTestId("history")).toContainText("Our team: Training");
  });

  test("a second request can be cancelled with a note; the request page passes axe in every theme and at 390 px", async ({ page }) => {
    await open(page, "/own-models/new");
    await page.getByLabel("Name of your model").fill("pw-second");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    for (const [theme, width] of [["dark", 1280], ["light", 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((t) => { localStorage.setItem("gw-theme", t); document.documentElement.classList.toggle("dark", t === "dark"); }, theme);
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await axeSerious(page), `${theme} ${width}`).toEqual([]);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "Cancel request" }).click();
    const dlg = page.getByRole("dialog", { name: "Cancel this request?" });
    await dlg.getByLabel("Why? (optional)").fill("changed my mind");
    await dlg.getByRole("button", { name: "Cancel request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Cancelled");
    await expect(page.getByTestId("history")).toContainText("changed my mind");
    await page.goto("/own-models");
    await expect(page.getByTestId("own-model-row")).toHaveCount(2);
  });
});
