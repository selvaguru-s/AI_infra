import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The emerald pilot on /models (packages/ui/src/pilot-emerald.css): it must work on every display size, stay accessible in light and dark, respect
// reduced motion, and change NOTHING outside /models. A visitor who is not signed in.
test.use({ storageState: { cookies: [], origins: [] } });

const WIDTHS = [390, 768, 1024, 1280, 1536, 1920, 2560];
const setTheme = (page: Page, theme: string) => page.addInitScript((t) => { try { localStorage.setItem("gw-theme", t); } catch { /* private mode */ } }, theme);
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const ready = async (page: Page) => { await expect(page.getByRole("heading", { name: "Models", level: 1 })).toBeVisible(); await expect(page.locator("[data-offer]").first()).toBeVisible(); };

test.describe("emerald pilot on /models", () => {
  for (const theme of ["light", "dark"]) {
    test(`every display size from 390 to 2560 px: no sideways scroll, no serious accessibility problems (${theme})`, async ({ page }) => {
      test.setTimeout(240_000);
      await setTheme(page, theme);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/models");
        await ready(page);
        await page.waitForTimeout(450); // the entrance animation (200 ms plus a stagger) is over
        expect(await noSideScroll(page), `${width}px: the page must not scroll sideways`).toBe(true);
        expect(await axeSerious(page), `${width}px ${theme}`).toEqual([]);
      }
    });
  }

  test("from 1024 px the filters are a side panel that stays in view while the list scrolls", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/models");
    await ready(page);
    const panel = page.locator('aside[aria-label="Filters"]');
    await expect(page.getByLabel("Search models")).toBeVisible();   // no button to press first
    await expect(page.getByRole("button", { name: /^Filters/ })).toBeHidden();
    expect(await panel.evaluate((el) => getComputedStyle(el).position)).toBe("sticky");
    const listWidth = (await page.locator('section[aria-label="Results"]').boundingBox())!.width;
    expect(listWidth).toBeGreaterThan(800);                           // the list uses the rest of the width
    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(300);
    const box = (await panel.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeLessThan(120);                                  // still at the top of the window after scrolling
    await expect(page.getByLabel("Search models")).toBeInViewport();
  });

  test("below 1024 px the filters sit behind a Filters button that shows how many are active", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await page.goto("/models");
    await ready(page);
    const button = page.getByRole("button", { name: /^Filters/ });
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByLabel("Search models")).toBeHidden();
    await button.click();
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByLabel("Search models")).toBeVisible();
    await page.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Chat", exact: true }).click();
    await page.getByLabel("Search models").fill("gpt");
    await expect(button).toContainText("2 active");
    await page.getByRole("button", { name: /^Clear 2 filters/ }).click();
    await expect(button).not.toContainText("active");
    await expect(page.getByLabel("Search models")).toHaveValue("");
  });

  test("the look is emerald in the pilot: buttons, active toggle, nav underline, card lift on hover", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/models");
    await ready(page);
    expect(await page.getByRole("link", { name: "Get started" }).evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(4, 120, 87)");
    await expect(page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Models" })).toHaveAttribute("aria-current", "page");
    await page.waitForTimeout(400);
    const card = page.locator('dl[aria-label="Catalog totals"] > div').first();
    expect(["none", "matrix(1, 0, 0, 1, 0, 0)"]).toContain(await card.evaluate((el) => getComputedStyle(el).transform));   // at rest
    await card.hover();
    await page.waitForTimeout(350);
    expect(await card.evaluate((el) => getComputedStyle(el).transform)).toBe("matrix(1, 0, 0, 1, 0, -2)");   // lifted 2 px
    expect(await card.evaluate((el) => getComputedStyle(el).boxShadow)).toContain("rgba(4, 120, 87");        // with the emerald glow
  });

  test("with reduced motion asked for, nothing animates or transitions for longer than a blink", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/models");
    await ready(page);
    const card = page.locator('dl[aria-label="Catalog totals"] > div').first();
    const ms = (s: string) => Math.max(...s.split(",").map((x) => (x.trim().endsWith("ms") ? parseFloat(x) : parseFloat(x) * 1000)));
    expect(ms(await card.evaluate((el) => getComputedStyle(el).animationDuration))).toBeLessThanOrEqual(1);
    expect(ms(await card.evaluate((el) => getComputedStyle(el).transitionDuration))).toBeLessThanOrEqual(1);
    const button = page.getByRole("link", { name: "Get started" });
    expect(ms(await button.evaluate((el) => getComputedStyle(el).transitionDuration))).toBeLessThanOrEqual(1);
  });

  test("the grid view lifts a card on hover and keeps its text readable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/models");
    await ready(page);
    await page.getByRole("radio", { name: "By model" }).click();
    await page.getByRole("radio", { name: "Grid view" }).click();
    const first = page.locator("ul.grid li a").first();
    await expect(first).toBeVisible();
    await page.waitForTimeout(500);
    await first.hover();
    await page.waitForTimeout(350);
    expect(await first.evaluate((el) => getComputedStyle(el).transform)).toBe("matrix(1, 0, 0, 1, 0, -2)");
    expect(await axeSerious(page)).toEqual([]);
  });
});

test.describe("nothing outside /models changed", () => {
  test("the pilot attribute is only on /models; the docs, the login page and the status page keep the black-and-white look", async ({ page }) => {
    await page.goto("/models");
    await expect(page.locator('[data-pilot="emerald"]')).toHaveCount(1);
    for (const path of ["/docs", "/docs/developers/quickstart", "/login", "/status"]) {
      await page.goto(path);
      await expect(page.locator("[data-pilot]"), path).toHaveCount(0);
    }
    await page.goto("/login");
    const primary = page.getByRole("button", { name: "Sign in", exact: true });
    await expect(primary).toBeVisible();
    expect(await primary.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(24, 24, 27)");   // still the black primary
  });

  test("the docs header is not styled by the pilot (no emerald logo tile, no emerald underline)", async ({ page }) => {
    await page.goto("/docs");
    const logo = page.locator("header a > span[aria-hidden='true']").first();
    expect(await logo.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe("none");
  });
});
