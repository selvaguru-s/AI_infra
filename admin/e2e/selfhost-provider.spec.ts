import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Operator: adding a self-hosted (vLLM) provider on the Catalog page (Phase 5 F11). Needs the dev stack. Creates ONE throwaway provider and removes it
// (and its history lines) afterwards.
const OPERATOR = "e2e-selfhost-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const PROV = "selfhost-e2e";
let operatorId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function cleanup() {
  await svc("DELETE", `providers?id=eq.${PROV}`);
  await svc("DELETE", `catalog_changes?label=like.${PROV}*`);
  await svc("DELETE", `catalog_changes?label=like.E2E%20GPU*`);
  if (operatorId) await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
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

test.beforeAll(async () => {
  operatorId = await ensureUser(OPERATOR);
  await cleanup();
  await svc("POST", "platform_admins", { user_id: operatorId });
});
test.afterAll(async () => { await cleanup(); });

test("the operator adds a self-hosted server: the id and the environment names are explained inside the dialog; it serves no public offers", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
  await page.getByRole("tab", { name: /Providers/ }).click();
  const table = page.getByRole("table", { name: "Providers" });
  await page.getByRole("button", { name: "Add provider" }).click();
  const dlg = page.getByRole("dialog");

  // choosing the type fills the id prefix and says which variables the gateway reads
  await dlg.getByRole("radio", { name: /Self-hosted \(vLLM\)/ }).check();
  await expect(dlg.getByLabel("Id", { exact: true })).toHaveValue("selfhost-");
  await dlg.getByLabel("Id", { exact: true }).fill("gpu1");
  await dlg.getByLabel("Name", { exact: true }).fill("E2E GPU");
  await dlg.getByRole("button", { name: "Add provider" }).click();
  await expect(dlg.getByRole("alert").filter({ hasText: "starts with selfhost-" })).toBeVisible(); // refused before anything is sent, inside the dialog
  await dlg.getByLabel("Id", { exact: true }).fill(PROV);
  await expect(dlg.getByTestId("env-names")).toContainText("SELFHOST_E2E_API_KEY");
  await expect(dlg.getByTestId("env-names")).toContainText("SELFHOST_E2E_BASE_URL");
  await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  await axeClean(page, "add dialog");
  // an Azure resource cannot take that id
  await dlg.getByRole("radio", { name: /Azure resource/ }).check();
  await dlg.getByRole("button", { name: "Add provider" }).click();
  await expect(dlg.getByRole("alert").filter({ hasText: "for self-hosted servers" })).toBeVisible();
  await dlg.getByRole("radio", { name: /Self-hosted \(vLLM\)/ }).check();
  await dlg.getByRole("button", { name: "Add provider" }).click();

  const row = table.getByRole("row", { name: /E2E GPU/ });
  await expect(row).toContainText("Self-hosted (vLLM)");
  await expect(row).toContainText("own models");
  const saved = (await rows(`providers?id=eq.${PROV}&select=kind,adapter`))[0] as { kind: string; adapter: string };
  expect(saved).toEqual({ kind: "built-in", adapter: "selfhost" });
  await axeClean(page, "providers tab");

  // it is not offered for public models: not in the Offers tab's provider choices
  await page.getByRole("tab", { name: /Offers/ }).click();
  await page.getByRole("combobox", { name: "Provider" }).first().click();
  await expect(page.getByRole("option", { name: "E2E GPU" })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /Azure/ }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  // the public prices sheet does not list it either
  await page.goto("/prices");
  await expect(page.getByText("E2E GPU")).toHaveCount(0);
});
