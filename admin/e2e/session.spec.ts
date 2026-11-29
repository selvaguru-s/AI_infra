import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, passOperatorMfa } from "./helpers";

// The operator app and the customer dashboard run on one host (localhost) with two ports, and browsers share cookies between ports.
// These tests prove the two sessions stay apart. Needs the dev stack (customer app on :3000, operator app on :3100).
const OPERATOR = "e2e-operator@gateway.local";
const CUSTOMER = "dash-owner@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
let operatorId = "";

async function svc(method: string, path: string, body?: unknown) {
  await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
}

async function signInOperator(page: Page) {
  await page.goto("http://localhost:3100/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}
async function signInCustomer(page: Page) {
  await page.goto("http://localhost:3000/login");
  await page.getByLabel("Email").fill(CUSTOMER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

test.beforeAll(async () => {
  operatorId = await ensureUser(OPERATOR);
  await ensureUser(CUSTOMER);
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
  await svc("POST", "platform_admins", { user_id: operatorId });
});
test.afterAll(async () => { await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`); });

test("signed out, every operator page leads to the login page", async ({ page }) => {
  for (const path of ["/", "/catalog", "/pricing"]) {
    await page.goto(`http://localhost:3100${path}`);
    await expect(page).toHaveURL("http://localhost:3100/login");
    await expect(page.getByRole("heading", { name: "Sign in to the operator tools" })).toBeVisible();
  }
  expect((await page.goto("http://localhost:3100/login"))?.headers()["x-robots-tag"]).toContain("noindex");
});

test("a wrong password is refused and the operator pages stay closed", async ({ page }) => {
  await page.goto("http://localhost:3100/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill("not-the-password-1");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: /invalid/i })).toBeVisible();
  await page.goto("http://localhost:3100/catalog");
  await expect(page).toHaveURL("http://localhost:3100/login");
});

test("the operator session and the customer session never mix", async ({ page, context }) => {
  test.setTimeout(120_000);
  await signInOperator(page);
  await expect(page.getByTestId("operator-email")).toHaveText(OPERATOR);
  const names = (await context.cookies()).map((c) => c.name);
  expect(names.some((n) => n.startsWith("sb-admin"))).toBe(true);
  expect(names.filter((n) => n.startsWith("sb-") && !n.startsWith("sb-admin"))).toEqual([]); // nothing the customer app would read

  // the operator sign-in does NOT sign in the customer app
  await page.goto("http://localhost:3000/");
  await expect(page).toHaveURL(/localhost:3000\/login/);
  // ...and the customer app has no operator pages at all (E2 removes them; until then they need a customer sign-in anyway)
  await signInCustomer(page);
  const all = (await context.cookies()).map((c) => c.name);
  expect(all.some((n) => n.startsWith("sb-admin"))).toBe(true);
  expect(all.some((n) => n.startsWith("sb-") && !n.startsWith("sb-admin"))).toBe(true);

  // signing in as a customer does not touch the operator session, and signing out of the operator app does not end the customer's
  await page.goto("http://localhost:3100/catalog");
  await expect(page.getByTestId("operator-email")).toHaveText(OPERATOR);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL("http://localhost:3100/login");
  await page.goto("http://localhost:3100/catalog");
  await expect(page).toHaveURL("http://localhost:3100/login");
  await page.goto("http://localhost:3000/");
  await expect(page).toHaveURL("http://localhost:3000/");
});

test("a customer sign-in alone does not open the operator app", async ({ page }) => {
  await signInCustomer(page);
  await page.goto("http://localhost:3100/catalog");
  await expect(page).toHaveURL("http://localhost:3100/login");
});
