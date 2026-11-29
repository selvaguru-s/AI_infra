import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD } from "./helpers";

// Phase 4 P2: the IP allowlist screen on the API keys page, end to end against the real gateway (dev stack on :8086).
// This test calls the gateway from this machine (127.0.0.1 / ::1): a key limited to another address gets 403 ip_not_allowed,
// and after the list is edited in the UI to include this machine, the same key works on the very next request (the dashboard
// asks the gateway to re-read the key: POST /admin/v1/keys/refresh).
const OWNER = "dash-owner@gateway.local";
const ORG = "IP allowlist UI e2e";
const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8086";

async function chat(key: string) {
  const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-5-mini", messages: [{ role: "user", content: "[[mock:words=3]] hello" }] }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

test.describe.serial("IP allowlist", () => {
  test.beforeAll(async () => { await deleteOrgsNamed(ORG); await ensureUser(OWNER); });
  test.afterAll(async () => { await deleteOrgsNamed(ORG); });

  test("a key limited to another address is refused; allowing this machine in the UI lets it through", async ({ page }) => {
    await signIn(page);
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("IP project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();

    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "API keys" }).click();
    await page.getByRole("button", { name: "Create key" }).first().click();
    await page.getByLabel("Name", { exact: true }).fill("ip-limited");
    const field = page.getByLabel("Allowed IP addresses");

    // a wrong entry is explained inside the dialog as you type, and the server refuses it too
    await field.fill("203.0.113.7\n300.1.1.1");
    await expect(page.getByRole("alert").filter({ hasText: '"300.1.1.1" is not an IP address or range' })).toBeVisible();
    await field.fill("0.0.0.0/0");
    await expect(page.getByRole("alert").filter({ hasText: "allows every address" })).toBeVisible();
    await page.getByRole("button", { name: "Create key" }).last().click();
    await expect(page.getByRole("textbox", { name: "API key" })).toHaveCount(0);

    // a documentation address only: this machine is not on the list
    await field.fill("203.0.113.7");
    await expect(page.getByText("Requests from anywhere else are refused (1 entry).")).toBeVisible();
    await page.getByRole("button", { name: "Create key" }).last().click();
    const input = page.getByRole("textbox", { name: "API key" });
    await expect(input).toBeVisible();
    const secret = await input.inputValue();
    await page.getByRole("button", { name: "I have saved it" }).click();

    const row = page.getByRole("row", { name: /ip-limited/ });
    await expect(row).toContainText("Only from 203.0.113.7");
    const blocked = await chat(secret);
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(403);
    expect(blocked.body.error.code).toBe("ip_not_allowed");

    // allow this machine (IPv4 and IPv6 loopback, one per line); the change reaches the gateway within seconds
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(field).toHaveValue("203.0.113.7");
    await field.fill("203.0.113.7\n127.0.0.1\n::1");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Key settings saved. They apply to the next request.")).toBeVisible();
    await expect(page.getByRole("row", { name: /ip-limited/ })).toContainText("Only from 3 IP ranges");
    const allowed = await chat(secret); // no waiting: the dashboard told the gateway to re-read the key
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);

    // and removing this machine again blocks it again
    await page.getByRole("row", { name: /ip-limited/ }).getByRole("button", { name: "Edit" }).click();
    await field.fill("203.0.113.7");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("row", { name: /ip-limited/ })).toContainText("Only from 203.0.113.7"); // this save finished (the earlier message is still shown)
    await expect(page.getByText("Key settings saved. They apply to the next request.")).toBeVisible();
    expect((await chat(secret)).status).toBe(403);
  });

  for (const theme of ["light", "dark"] as const) {
    test(`the key dialog with the IP field fits 390 px and passes axe in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
      await signIn(page);
      await page.goto("/keys");
      await page.getByRole("button", { name: "Create key" }).first().click();
      await page.getByLabel("Allowed IP addresses").fill("10.0.0.0/8\nnope");
      await expect(page.getByRole("alert").filter({ hasText: '"nope"' })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
    });
  }
});
