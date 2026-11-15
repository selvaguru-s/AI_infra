import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

const OWNER = "dash-owner@gateway.local";
test.beforeAll(async () => { await ensureUser(OWNER); });

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

test("the saved theme is applied before any script loads (no flash), and the switch persists", async ({ browser }) => {
  const ctx = await browser.newContext({ colorScheme: "light" });
  await ctx.addInitScript(() => localStorage.setItem("gw-theme", "dark"));
  const page = await ctx.newPage();
  await page.route("**/_next/static/**/*.js", (r) => r.abort()); // only the inline boot script can run
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(true);
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(9, 9, 11)");
  await ctx.close();

  // the device's own setting is the default
  const dark = await browser.newContext({ colorScheme: "dark" });
  const p2 = await dark.newPage();
  await p2.route("**/_next/static/**/*.js", (r) => r.abort());
  await p2.goto("/login", { waitUntil: "domcontentloaded" });
  expect(await p2.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  await dark.close();

  // choosing a theme in the UI survives a reload
  const ctx3 = await browser.newContext({ colorScheme: "light" });
  const p3 = await ctx3.newPage();
  await signIn(p3);
  await p3.getByRole("button", { name: "Color theme" }).click();
  await p3.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(p3.locator("html")).toHaveClass(/dark/);
  await p3.reload();
  await expect(p3.locator("html")).toHaveClass(/dark/);
  await p3.getByRole("button", { name: "Color theme" }).click();
  await p3.getByRole("menuitemradio", { name: "Match my device" }).click();
  await expect(p3.locator("html")).not.toHaveClass(/dark/);
  await ctx3.close();
});

test("desktop shows the sidebar with the locators other tests rely on", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page);
  await expect(page.getByRole("button", { name: "Open menu" })).toBeHidden();
  await expect(page.getByRole("combobox", { name: /Organization/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "+ New organization" })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main" });
  for (const l of ["Home", "Projects", "API keys", "Playground", "Provider keys", "Models", "Usage", "Logs", "Alerts", "Billing", "Members", "Settings"]) await expect(nav.getByRole("link", { name: l, exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "Help", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
});

test("phone and tablet use a drawer menu that closes after navigating", async ({ page }) => {
  await signIn(page);
  for (const [w, h] of [[390, 844], [820, 1180]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/");
    await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
    await page.getByRole("button", { name: "Open menu" }).click();
    const nav = page.getByRole("dialog", { name: "Menu" }).getByRole("navigation", { name: "Main" });
    await expect(nav).toBeVisible();
    await nav.getByRole("link", { name: "Projects" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); // no sideways scrolling
  }
});

test("reduced motion switches the page animation off", async ({ browser }) => {
  const ctx = await browser.newContext({ reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await signIn(page);
  const ms = await page.locator(".gw-page").evaluate((e) => parseFloat(getComputedStyle(e).animationDuration) * (getComputedStyle(e).animationDuration.endsWith("ms") ? 1 : 1000));
  expect(ms).toBeLessThan(1);
  await ctx.close();
});
