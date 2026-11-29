import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Operator: Teacher models on the Base models page (Phase 5 F6). Needs the dev stack. A model is offered to customers only after the operator confirms the provider's terms.
const OPERATOR = "e2e-teacher-operator@gateway.local";
const CUSTOMER = "e2e-teacher-customer@gateway.local";
const MODEL = "gpt-5-mini";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY!;
let operatorId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
/** What a signed-in CUSTOMER is offered. */
async function customerTeachers(): Promise<{ model: string }[]> {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: CUSTOMER, password: PASSWORD }) });
  const token = (await t.json()).access_token as string;
  const r = await fetch(`${SB}/rest/v1/rpc/teacher_models`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}" });
  return (await r.json()) as { model: string }[];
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
const row = (page: Page) => page.locator(`[data-testid=teacher-row][data-model="${MODEL}"]`);

test.beforeAll(async () => {
  operatorId = await ensureUser(OPERATOR);
  await ensureUser(CUSTOMER);
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
  await svc("DELETE", `teacher_models?model=eq.${MODEL}`);
  await svc("POST", "platform_admins", { user_id: operatorId });
});
test.afterAll(async () => { await svc("DELETE", `teacher_models?model=eq.${MODEL}`); if (operatorId) await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`); });

test("a teacher is offered only after the operator confirms the provider's terms; switching off stops offering it", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
  await page.getByRole("link", { name: "Base models", exact: true }).click();
  const section = page.getByTestId("teacher-models");
  await expect(section.getByRole("heading", { name: "Teacher models" })).toBeVisible();
  await expect(section).toContainText("No model is on yet, so customers do not see the option.");
  await section.getByLabel("Search models").fill(MODEL);
  await expect(row(page)).toBeVisible();
  await expect(row(page)).toHaveAttribute("data-enabled", "false");
  expect(await customerTeachers()).toEqual([]);
  await axeClean(page, "list");

  // switching on asks for the confirmation first; nothing changes until it is given
  await row(page).getByRole("switch", { name: `Offer ${MODEL} as a teacher` }).click();
  const dlg = page.getByRole("dialog", { name: `Offer ${MODEL} as a teacher?` });
  await expect(dlg).toContainText("training data for the customer's own model");
  await expect(dlg.getByRole("button", { name: "Switch on" })).toBeDisabled();
  expect(await rows(`teacher_models?model=eq.${MODEL}&select=enabled`)).toEqual([]);
  await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  await axeClean(page, "confirm dialog");
  await dlg.getByRole("checkbox", { name: /I have checked that this model's provider allows using its answers to train other models/ }).check();
  await dlg.getByRole("button", { name: "Switch on" }).click();
  await expect(row(page)).toHaveAttribute("data-enabled", "true");
  await expect(page.getByText(`${MODEL} is offered to customers as a teacher now.`)).toBeVisible();   // a toast, outside the section
  await expect(row(page)).toContainText(`Terms checked by ${OPERATOR} on`);
  const saved = (await rows(`teacher_models?model=eq.${MODEL}&select=enabled,terms_confirmed_by,terms_confirmed_at`))[0] as { enabled: boolean; terms_confirmed_by: string; terms_confirmed_at: string };
  expect(saved).toMatchObject({ enabled: true, terms_confirmed_by: operatorId });
  expect(saved.terms_confirmed_at).toBeTruthy();
  expect(await customerTeachers()).toEqual([{ model: MODEL }]);
  await expect(section).toContainText("1 on.");
  await axeClean(page, "list with a model on");
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // switching off is immediate and keeps who confirmed it before
  await page.setViewportSize({ width: 1280, height: 900 });
  await row(page).getByRole("switch", { name: `Offer ${MODEL} as a teacher` }).click();
  await expect(row(page)).toHaveAttribute("data-enabled", "false");
  await expect(page.getByText(/is no longer offered as a teacher/)).toBeVisible();
  await expect(row(page)).toContainText("(off now)");
  expect(await customerTeachers()).toEqual([]);
});

test("a customer account cannot reach the operator's teacher list", async () => {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: CUSTOMER, password: PASSWORD }) });
  const token = (await t.json()).access_token as string;
  for (const [fn, body] of [["platform_list_teacher_models", {}], ["platform_set_teacher_model", { p_model: MODEL, p_enabled: true, p_terms_checked: true }]] as const) {
    const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect(r.status, fn).toBe(403);
    expect((await r.json()).code, fn).toBe("42501");
  }
  expect(await rows(`teacher_models?model=eq.${MODEL}&enabled=eq.true&select=model`)).toEqual([]);   // still not on: the attempt changed nothing
});
