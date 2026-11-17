import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Billing UI e2e";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
let orgId = "";
let ownerId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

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

const balance = async (page: Page) => parseFloat(((await page.getByTestId("balance").textContent()) ?? "").replace("$", ""));

test.describe.serial("billing pages", () => {
  test.beforeAll(async () => {
    ownerId = await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
    await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
  });
  test.afterAll(async () => {
    // put the test price back to the unverified placeholder
    const m = (await rows("models?public_name=eq.gpt-6-sol&owner_org_id=is.null&select=id"))[0] as { id: string } | undefined;
    if (m) await svc("PATCH", `model_routes?model_id=eq.${m.id}&provider=eq.azure-openai`, { input_price: 1, output_price: 4, cached_input_price: null, verified_at: null, price_updated_by: null });
    await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
    await deleteOrgsNamed(ORG);
  });

  test("setup: a new organization", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
  });

  test("an owner sees the balance and the pricing, and amounts outside the allowed range are refused", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Billing" }).click();
    await expect(page.getByRole("heading", { name: "Billing" })).toBeVisible();
    await expect(page.getByTestId("balance")).toContainText("$");
    await expect(page.getByText(/provider cost \+ .*% when our provider keys serve the request/)).toBeVisible();
    await expect(page.getByText("Platform pricing")).toHaveCount(0); // not a platform operator
    await page.getByLabel("Amount (USD)").fill("1");
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await expect(page.locator("[data-slot=alert-root]")).toContainText(/Top-ups are between \$/);
  });

  test("a declined test payment credits nothing; a successful one adds exactly its amount", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/billing");
    const start = await balance(page);

    await page.getByLabel("Amount (USD)").fill("10");
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await expect(page).toHaveURL(/\/billing\/checkout\/pay_/);
    await expect(page.getByTestId("checkout-amount")).toHaveText("$10.00");
    await expect(page.getByText("Test payment: no real money moves.")).toBeVisible();
    await page.getByRole("button", { name: "Simulate a declined card" }).click();
    await expect(page.getByText("Payment declined.")).toBeVisible();
    await page.getByRole("button", { name: "Back to billing" }).click();
    await expect(page).toHaveURL(/\/billing$/);
    expect(await balance(page)).toBeCloseTo(start, 2);
    await expect(page.getByRole("cell", { name: /^failed/ })).toBeVisible();

    await page.getByLabel("Amount (USD)").fill("12.50");
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await expect(page.getByTestId("checkout-amount")).toHaveText("$12.50");
    await page.getByRole("button", { name: "Pay $12.50" }).click();
    await expect(page.getByText("Payment received. Your credit was added.")).toBeVisible();
    await page.getByRole("button", { name: "Back to billing" }).click();
    await expect.poll(() => balance(page)).toBeCloseTo(start + 12.5, 2);
    await expect(page.getByRole("cell", { name: /^succeeded/ }).first()).toBeVisible();
    await expect(page.getByRole("cell", { name: "Top-up" }).first()).toBeVisible();
    // paying the same checkout again is not possible
    const ref = ((await rows(`payments?org_id=eq.${orgId}&status=eq.succeeded&select=provider_ref`))[0] as { provider_ref: string }).provider_ref;
    await page.goto(`/billing/checkout/${ref}`);
    await expect(page.getByRole("button", { name: /^Pay/ })).toHaveCount(0);
  });

  test("the platform pricing page does not exist for a normal user", async ({ page }) => {
    await signInToOrg(page);
    // the page streams behind a loading skeleton, so the HTTP status is 200; what matters is that none of the page is shown
    await page.goto("/admin/billing");
    await expect(page.getByText("This page could not be found.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Platform pricing" })).toHaveCount(0);
  });

  test("a platform admin overrides an organization's pricing and adjusts its credit", async ({ page }) => {
    await svc("POST", "platform_admins", { user_id: ownerId });
    await signInToOrg(page);
    await page.goto("/billing");
    const start = await balance(page);
    await page.getByRole("link", { name: /Platform pricing/ }).click();
    await expect(page.getByRole("heading", { name: "Platform pricing" })).toBeVisible();
    const row = page.getByRole("row", { name: new RegExp(ORG) });

    await row.getByRole("button", { name: "Pricing" }).click();
    await page.getByLabel("Markup (%)").last().fill("7");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Organization pricing saved.")).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(ORG) })).toContainText("7%");

    await page.getByRole("row", { name: new RegExp(ORG) }).getByRole("button", { name: "Adjust credit" }).click();
    await page.getByLabel("Amount ($, negative removes)").fill("3");
    await page.getByLabel("Note").fill("goodwill");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByText("Added $3.00.")).toBeVisible();

    await page.goto("/billing");
    await expect.poll(() => balance(page)).toBeCloseTo(start + 3, 2);
    await expect(page.getByText(/provider cost \+ 7% when our provider keys/)).toBeVisible();
    await expect(page.getByRole("cell", { name: "goodwill" })).toBeVisible();
    // model prices: an unverified placeholder becomes a verified price (and is put back afterwards)
    await page.goto("/admin/billing");
    await page.getByLabel("Search models").fill("gpt-6-sol");
    const priceRow = page.getByRole("row", { name: /GPT-6 Sol/ });
    await expect(priceRow).toContainText("Not verified");
    await priceRow.getByRole("button", { name: "Edit price" }).click();
    await page.getByRole("dialog").getByLabel("Input price", { exact: true }).fill("3");
    await page.getByRole("dialog").getByLabel("Output price", { exact: true }).fill("12");
    await page.getByRole("button", { name: "Save price" }).click();
    await expect(page.getByText("Price saved and marked as verified.")).toBeVisible();
    await page.goto("/models/gpt-6-sol");
    await expect(page.getByText("Price not verified")).toHaveCount(0);
    const audit = (await rows(`audit_log?org_id=eq.${orgId}&action=in.(billing.pricing_changed,billing.credit_adjusted)&select=action`)) as { action: string }[];
    expect(audit.map((a) => a.action).sort()).toEqual(["billing.credit_adjusted", "billing.pricing_changed"]);

    // model quality scores (3.12a): a placeholder baseline becomes a verified one (and is put back afterwards)
    const q = "model_task_scores?org_id=is.null&model=eq.gpt-6-sol&task=eq.general";
    const before = ((await rows(`${q}&select=quality,verified,note`)) as { quality: string; verified: boolean; note: string | null }[])[0];
    expect(before.verified).toBe(false);
    await page.goto("/admin/billing");
    await expect(page.getByRole("heading", { name: "Model quality scores" })).toBeVisible();
    await page.getByLabel("Search scores").fill("gpt-6-sol");
    const scoreRow = page.locator('[data-testid="score-row"][data-model="gpt-6-sol"][data-task="general"]');
    await expect(scoreRow).toContainText("Not verified");
    await expect(scoreRow).toHaveAttribute("data-quality", String(Number(before.quality)));
    await scoreRow.getByRole("button", { name: "Edit score" }).click();
    await page.getByRole("dialog").getByLabel("Quality", { exact: true }).fill("1.5");
    await page.getByRole("button", { name: "Save score" }).click();
    await expect(page.getByText("Quality is a number between 0 and 1.")).toBeVisible(); // refused before it reaches the database
    await page.getByRole("dialog").getByLabel("Quality", { exact: true }).fill("0.91");
    await page.getByRole("dialog").getByLabel("Note (where the number comes from)").fill("measured in e2e");
    await page.getByRole("button", { name: "Save score" }).click();
    await expect(page.getByText("Score saved and marked as verified.")).toBeVisible();
    const after = ((await rows(`${q}&select=quality,verified,note`)) as { quality: string; verified: boolean; note: string | null }[])[0];
    expect(Number(after.quality)).toBe(0.91);
    expect(after.verified).toBe(true);
    expect(after.note).toBe("measured in e2e");
    await svc("PATCH", q, { quality: Number(before.quality), verified: false, note: before.note });
  });
});
