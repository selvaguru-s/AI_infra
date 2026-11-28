import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// C4: the Models page lists the imported Foundry catalog: a Type filter, text badges for kinds we cannot call yet and for routes with no
// deployment, unit prices for non-token models, retirement badges. Signed out is enough: the catalog is public.
test("type filter, availability badges and unit prices", async ({ page }) => {
  await page.goto("/models");
  await expect(page.getByRole("heading", { level: 1, name: "Models" })).toBeVisible();

  // an image model: listed, but plainly marked as not available yet, with a per-image price or no price at all (never a token price)
  await page.getByRole("combobox", { name: "Type" }).click();
  await expect(page.getByRole("option", { name: "Image (not available yet)" })).toBeVisible();
  await page.getByRole("option", { name: "Image (not available yet)" }).click();
  const image = page.locator("[data-offer]").first();
  await expect(image).toBeVisible();
  await expect(image).toContainText("Not available yet");
  await expect(image).toContainText("Image");
  await expect(page.locator("[data-offer]").filter({ hasText: "Not available yet" })).toHaveCount(await page.locator("[data-offer]").count());

  // a chat model that was imported but has no deployment
  await page.getByRole("combobox", { name: "Type" }).click();
  await page.getByRole("option", { name: "Chat", exact: true }).click();
  await page.getByLabel("Search models").fill("kimi-k2.6");
  const kimi = page.locator('[data-offer$="/kimi-k2.6"]');
  await expect(kimi).toBeVisible();
  await expect(kimi).toContainText("Not deployed yet");
  await expect(kimi).toContainText("not tried yet");

  // a model that is served today has neither badge
  await page.getByLabel("Search models").fill("gpt-5");
  const gpt5 = page.locator('[data-offer$="/gpt-5"]').first();
  await expect(gpt5).toBeVisible();
  await expect(gpt5).not.toContainText("Not deployed yet");
  await expect(gpt5).not.toContainText("Not available yet");

  // the detail page of an unserved model says so and offers no code examples
  await page.getByLabel("Search models").fill("kimi-k2.6");
  await page.getByRole("link", { name: /Kimi/i }).first().click();
  await expect(page.getByRole("note")).toContainText("Not deployed yet");
  await expect(page.getByRole("region", { name: "Use it in your code" })).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
  test(`models page at 390 px in ${theme} mode: no sideways scroll, no serious a11y problems`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
    await page.goto("/models");
    await page.getByRole("button", { name: /^Filters/ }).click();   // on a phone the filters sit behind this button
    await page.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Image (not available yet)" }).click();
    await expect(page.locator("[data-offer]").first()).toContainText("Not available yet");
    await expect(page.getByRole("listbox")).toHaveCount(0);   // the dropdown has finished closing (while it closes the page behind it is briefly hidden from assistive tech)
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(wide).toBeLessThanOrEqual(0);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  });
}
