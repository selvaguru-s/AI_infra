import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

const OWNER = "dash-owner@gateway.local";
test.beforeAll(async () => { await ensureUser(OWNER); });

async function login(page: Page, theme: "light" | "dark") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};

// Phase 5 F1: Settings > Training data. Off by default; ON needs the data-use note; OFF is one click; every change is a database call.
for (const [theme, width] of [["light", 1280], ["dark", 1280], ["light", 390]] as const) {
  test(`settings: training data switch round trip, ${theme} at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await login(page, theme);
    await page.goto("/settings");
    const card = page.locator("[data-slot=card]").filter({ hasText: "Training data (" });
    const sw = card.getByRole("switch", { name: "Collect training data" });
    await expect(card).toBeVisible();

    // start from Off whatever an earlier run left behind (turning it off needs no dialog)
    if ((await sw.getAttribute("aria-checked")) === "true") { await sw.click(); await expect(sw).toHaveAttribute("aria-checked", "false"); }
    await expect(card.getByTestId("training-state")).toHaveText("Off");

    // ON opens the note; Cancel changes nothing
    await sw.click();
    const dlg = page.getByRole("dialog", { name: "Before you turn on training data" });
    await expect(dlg).toBeVisible();
    await expect(dlg).toContainText("never slows or blocks your requests");
    await expect(dlg).toContainText("Turning this off stops new copies");
    expect(await axeSerious(page)).toEqual([]);
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await expect(dlg).toBeHidden();
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await expect(card.getByTestId("training-state")).toHaveText("Off");

    // accept: On, and it is still On after a reload (it comes from the database)
    await sw.click();
    await dlg.getByRole("button", { name: "I accept, turn on" }).click();
    await expect(dlg).toBeHidden();
    await expect(card.getByTestId("training-state")).toHaveText("On");
    await page.reload();
    await expect(card.getByRole("switch", { name: "Collect training data" })).toHaveAttribute("aria-checked", "true");
    await expect(card).toContainText("Accepted on");

    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(await axeSerious(page)).toEqual([]);

    // OFF is one click, no dialog
    await card.getByRole("switch", { name: "Collect training data" }).click();
    await expect(card.getByTestId("training-state")).toHaveText("Off");
    await page.reload();
    await expect(card.getByRole("switch", { name: "Collect training data" })).toHaveAttribute("aria-checked", "false");
  });
}
