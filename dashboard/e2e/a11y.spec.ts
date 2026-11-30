import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

const OWNER = "dash-owner@gateway.local";
test.beforeAll(async () => { await ensureUser(OWNER); });

// Automated accessibility scan (axe, WCAG 2 A + AA) of every page, light and dark. Serious and critical findings fail the test,
// which covers color contrast, names for buttons and links, form labels, landmark structure and ARIA misuse.
const PAGES = ["/", "/projects", "/keys", "/playground", "/credentials", "/models", "/intelligence", "/agents", "/prompts", "/datasets", "/evals", "/quality", "/rules", "/routing", "/savings", "/advisor", "/usage", "/logs", "/alerts", "/billing", "/members", "/settings", "/audit", "/security", "/account", "/help"];

test("signed-out pages: login and status are accessible in light and dark", async ({ page }) => {
  test.setTimeout(180_000);
  for (const theme of ["light", "dark"]) {
    await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
    for (const path of ["/login", "/status", "/models", "/models/gpt-5", "/docs", "/docs/guides/how-it-works", "/docs/developers/quickstart"]) {
      await page.goto(path);
      await page.waitForTimeout(700);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      const bad = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      expect(bad.map((v) => `${path} ${theme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
    }
  }
});

for (const theme of ["light", "dark"] as const) {
  test(`app pages are accessible in ${theme} mode`, async ({ page }) => {
    test.setTimeout(280_000);
    await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    const found: string[] = [];
    for (const path of PAGES) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await page.waitForTimeout(900);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
      for (const v of r.violations.filter((x) => x.impact === "serious" || x.impact === "critical")) found.push(`${path}: ${v.id} (${v.nodes.length}) e.g. ${v.nodes[0]?.target?.join(" ")}`);
    }
    expect(found).toEqual([]);
  });
}
