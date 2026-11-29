import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, passOperatorMfa } from "./helpers";

// Text in a table cell must stay inside its own cell on the operator tables that hold longer text (Models: capabilities, History: details,
// Base models: licence). A cell with max-w-* but whitespace-nowrap (the shared default) let the text run across the next column.
// Reads the real catalog (nothing is created except an operator row that is removed again). Needs the dev stack.
const OPERATOR = "e2e-tabletext-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
let operatorId = "";
const svc = (method: string, path: string, body?: unknown) => fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

const overflowing = (page: Page) => page.evaluate(() => {
  const bad: string[] = [];
  document.querySelectorAll("table tbody tr").forEach((tr, r) => tr.querySelectorAll("td").forEach((td, c) => {
    const range = document.createRange(); range.selectNodeContents(td);
    const content = range.getBoundingClientRect(), box = td.getBoundingClientRect();
    if (content.width > 0 && content.right > box.right + 1) bad.push(`row ${r} cell ${c}: text ends at ${Math.round(content.right)}px, the cell at ${Math.round(box.right)}px`);
  }));
  return bad;
});

test.beforeAll(async () => { operatorId = await ensureUser(OPERATOR); await svc("POST", "platform_admins", { user_id: operatorId }); });
test.afterAll(async () => { if (operatorId) await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`); });

for (const width of [1280, 390]) {
  test(`operator tables keep their text inside the cells at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/login");
    await page.getByLabel("Email").fill(OPERATOR);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await passOperatorMfa(page, OPERATOR);
    await expect(page).toHaveURL("http://localhost:3100/catalog");
    await page.getByRole("tab", { name: /^Models/ }).click();
    await expect(page.locator("table tbody tr").first()).toBeVisible();
    expect(await overflowing(page), "Models tab").toEqual([]);
    await page.getByRole("tab", { name: "History" }).click();
    await expect(page.locator("table tbody tr").first()).toBeVisible();
    expect(await overflowing(page), "History tab").toEqual([]);
    await page.getByRole("link", { name: "Base models", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Base models", exact: true })).toBeVisible();
    expect(await overflowing(page), "Base models").toEqual([]);
  });
}
