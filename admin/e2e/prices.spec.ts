import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Operator: the Prices sheet (many provider prices edited in cells and saved together, plus the platform markup). Needs the dev stack.
// Creates a throwaway model with two switched-off offers on the existing azure-openai provider and removes them afterwards (and their audit rows).
const OPERATOR = "e2e-prices-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const MODEL = "e2e-prices-model";
const PROV = "azure-openai";
let operatorId = "";
let originalMarkup = 5;

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function cleanup() {
  const m = (await rows(`models?public_name=eq.${MODEL}&owner_org_id=is.null&select=id`))[0] as { id: string } | undefined;
  if (m) {
    await svc("DELETE", `model_routes?model_id=eq.${m.id}`);
    await svc("DELETE", `models?id=eq.${m.id}`);
  }
  await svc("DELETE", `catalog_changes?label=like.${MODEL}*`); // the history is permanent by design; this spec's throwaway entries are removed
}
async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}
async function openSheet(page: Page) {
  await page.getByRole("link", { name: "Prices", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Prices", exact: true })).toBeVisible();
  await page.getByLabel("Search offers").fill(MODEL);
  await expect(page.locator("[data-offer]")).toHaveCount(2);
}
const route = async (deployment: string) => (await rows(`model_routes?select=input_price,output_price,cached_input_price,verified_at,models!inner(public_name)&provider=eq.${PROV}&provider_model_id=eq.${deployment}&models.public_name=eq.${MODEL}`))[0] as { input_price: number; output_price: number; cached_input_price: number | null; verified_at: string | null };
const cell = (page: Page, label: string, deployment: string) => page.locator(`input[aria-label^="${label}, E2E Prices Model on "][aria-label$="deployment ${deployment}"]`);

async function axeClean(page: Page, where: string) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
    await page.waitForTimeout(500);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${where} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

test.beforeAll(async () => {
  operatorId = await ensureUser(OPERATOR);
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
  await cleanup();
  originalMarkup = Number(((await rows("billing_settings?select=default_markup_pct"))[0] as { default_markup_pct: number }).default_markup_pct);
  await svc("POST", "platform_admins", { user_id: operatorId });
  const m = (await svc("POST", "models", { public_name: MODEL, display_name: "E2E Prices Model", vendor: "E2E", context_length: 8000, capabilities: { chat: true } }))[0] as { id: string };
  await svc("POST", "model_routes", [
    { model_id: m.id, provider: PROV, provider_model_id: "e2e-prices-a", priority: 1, input_price: 1, output_price: 4, cached_input_price: null, enabled: false },
    { model_id: m.id, provider: PROV, provider_model_id: "e2e-prices-b", priority: 2, input_price: 3, output_price: 12, cached_input_price: 0.3, enabled: false },
  ]);
  await svc("DELETE", `catalog_changes?label=like.${MODEL}*`); // the inserts above were audited; start the test from an empty history for this model
});
test.afterAll(async () => {
  await cleanup();
  await svc("PATCH", "billing_settings?id=eq.1", { default_markup_pct: originalMarkup });
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
});

test.describe.serial("operator: price sheet", () => {
  test("the sheet lists offers with the markup applied to the customer price", async ({ page }) => {
    await signIn(page);
    await openSheet(page);
    const row = page.locator('[data-offer$="/e2e-prices-model"]').first();
    await expect(row).toContainText("E2E Prices Model");
    await expect(page.getByText("No changes yet.")).toBeVisible();
    const m = originalMarkup;
    const expected = (1 * (1 + m / 100)).toFixed(4).replace(/0+$/, "");
    const [w, f = ""] = expected.split(".");
    await expect(row).toContainText(`$${w}.${f.padEnd(2, "0")}`); // input 1 at the current markup
    await expect(row).toContainText("Not deployed yet");
  });

  test("edit several cells, see the change marked, tick Checked, save once: the database and the history follow", async ({ page }) => {
    await signIn(page);
    await openSheet(page);
    await cell(page, "Input price", "e2e-prices-a").fill("2");
    await cell(page, "Output price", "e2e-prices-a").fill("10");
    await cell(page, "Cache read price", "e2e-prices-a").fill("0.2");
    await cell(page, "Output price", "e2e-prices-b").fill("13");
    await expect(page.getByText(/2\s+rows changed, not saved/)).toBeVisible();
    await expect(page.getByText("Changed", { exact: true })).toHaveCount(2); // marked in words, not only by colour
    await page.getByRole("button", { name: "Mark changed rows as checked" }).click();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText(/Saved 2 rows/)).toBeVisible();
    await expect(page.getByText("No changes yet.")).toBeVisible();
    const a = await route("e2e-prices-a");
    expect([Number(a.input_price), Number(a.output_price), Number(a.cached_input_price)]).toEqual([2, 10, 0.2]);
    expect(a.verified_at).not.toBeNull();
    const b = await route("e2e-prices-b");
    expect([Number(b.input_price), Number(b.output_price)]).toEqual([3, 13]); // b's input was not touched
    expect(b.verified_at).not.toBeNull();
    const audit = await rows(`catalog_changes?select=action,entity&label=like.${MODEL}*&entity=eq.route`);
    expect(audit.length).toBe(2); // one history line per changed offer
  });

  test("a bad price blocks the save and says why; Escape puts the cell back", async ({ page }) => {
    await signIn(page);
    await openSheet(page);
    const input = cell(page, "Input price", "e2e-prices-a");
    await input.fill("-1");
    await expect(page.getByRole("alert").filter({ hasText: /between 0 and 10,000/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await input.press("Escape");
    await expect(input).toHaveValue("2");
    await expect(page.getByText("No changes yet.")).toBeVisible();
    await input.fill("5000000");
    await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(input).toHaveValue("2");
  });

  test("Enter and the arrow keys move between rows; edits survive a filter change; Discard drops them", async ({ page }) => {
    await signIn(page);
    await openSheet(page);
    const a = cell(page, "Input price", "e2e-prices-a");
    const b = cell(page, "Input price", "e2e-prices-b");
    await a.focus();
    await page.keyboard.press("Enter");
    await expect(b).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(a).toBeFocused();
    await a.fill("2.5");
    await page.getByLabel("Search offers").fill("no-such-model-zzz");
    await expect(page.getByText("No offers match.")).toBeVisible();
    await expect(page.getByText(/1\s+row changed/)).toBeVisible(); // still counted while hidden by the filter
    await page.getByLabel("Search offers").fill(MODEL);
    await expect(a).toHaveValue("2.5");
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(a).toHaveValue("2");
  });

  test("the markup is edited on the sheet, the customer price follows live, and it is saved for the platform", async ({ page }) => {
    await signIn(page);
    await openSheet(page);
    await page.getByLabel("Markup (%)").fill("7");
    const row = page.locator('[data-offer$="/e2e-prices-model"]').first(); // input 2 at 7% = 2.14
    await expect(row).toContainText("$2.14");
    await expect(page.getByRole("button", { name: "Save markup" })).toBeEnabled();
    await page.getByRole("button", { name: "Save markup" }).click();
    await expect(page.getByText(/Saved\. Gateways pick up new prices within 30 seconds/)).toBeVisible();
    expect(Number(((await rows("billing_settings?select=default_markup_pct"))[0] as { default_markup_pct: number }).default_markup_pct)).toBe(7);
    await page.getByLabel("Markup (%)").fill("900"); // out of range: the server says so inside the page
    await page.getByRole("button", { name: "Save markup" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /markup 0-500%/ })).toBeVisible();
    await svc("PATCH", "billing_settings?id=eq.1", { default_markup_pct: originalMarkup });
  });

  test("the sheet is accessible in light and dark and fits a phone", async ({ page }) => {
    await signIn(page);
    await openSheet(page);
    await cell(page, "Input price", "e2e-prices-a").fill("2.5"); // the changed-row state is part of the scan
    await axeClean(page, "prices");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0); // the table scrolls inside its own frame
    await axeClean(page, "prices phone");
  });
});
