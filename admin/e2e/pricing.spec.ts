import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Operator app: Platform pricing (markup, credit adjustments, quality scores). Needs the dev stack. Makes its own throwaway organization.
const OPERATOR = "e2e-operator@gateway.local";
const ORG = "Operator pricing e2e";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
let orgId = "";
let operatorId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}

test.describe.serial("operator: platform pricing", () => {
  test.beforeAll(async () => {
    operatorId = await ensureUser(OPERATOR);
    await deleteOrgsNamed(ORG);
    await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
    await svc("POST", "platform_admins", { user_id: operatorId });
    orgId = (await svc("POST", "orgs", { name: ORG }))[0].id; // the billing row is created by the database
  });
  test.afterAll(async () => {
    const m = (await rows("models?public_name=eq.gpt-6-sol&owner_org_id=is.null&select=id"))[0] as { id: string } | undefined;
    if (m) await svc("PATCH", `model_routes?model_id=eq.${m.id}&provider=eq.azure-openai`, { input_price: 1, output_price: 4, cached_input_price: null, verified_at: null, price_updated_by: null });
    await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
    await deleteOrgsNamed(ORG);
  });

  test("an operator overrides an organization's pricing, adjusts its credit and sets a quality score", async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page);
    await page.getByRole("navigation", { name: "Operator" }).getByRole("link", { name: "Pricing" }).click();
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

    // model prices moved to the Catalog page (admin-catalog.spec.ts covers editing): this page points there
    await page.goto("/pricing");
    await expect(page.getByRole("heading", { name: "Model prices" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Catalog", exact: true }).first()).toBeVisible();
    const ledger = (await rows(`credit_ledger?org_id=eq.${orgId}&kind=eq.adjustment&select=amount_micro,ref`)) as { amount_micro: number; ref: string }[];
    expect(ledger.map((l) => [Number(l.amount_micro), l.ref])).toEqual([[3_000_000, "goodwill"]]);
    expect(Number(((await rows(`org_billing?org_id=eq.${orgId}&select=markup_pct`))[0] as { markup_pct: string | number }).markup_pct)).toBe(7);
    const audit = (await rows(`audit_log?org_id=eq.${orgId}&action=in.(billing.pricing_changed,billing.credit_adjusted)&select=action`)) as { action: string }[];
    expect(audit.map((a) => a.action).sort()).toEqual(["billing.credit_adjusted", "billing.pricing_changed"]);

    // model quality scores (3.12a): a placeholder baseline becomes a verified one (and is put back afterwards)
    const q = "model_task_scores?org_id=is.null&model=eq.gpt-6-sol&task=eq.general";
    const before = ((await rows(`${q}&select=quality,verified,note`)) as { quality: string; verified: boolean; note: string | null }[])[0];
    expect(before.verified).toBe(false);
    await page.goto("/pricing");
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

  test("Platform pricing is accessible in light and dark and fits a phone", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await page.goto("/pricing");
    await expect(page.getByRole("heading", { name: "Platform pricing" })).toBeVisible();
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
      await page.waitForTimeout(500);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("heading", { name: "Platform pricing" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
