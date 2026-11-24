import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

const OWNER = "dash-owner@gateway.local";
test.beforeAll(async () => { await ensureUser(OWNER); });

// Z6: the provider-keys page is Azure only: endpoint + key + optional label, no provider picker, no region field.
// Saving a real key needs a real Azure host (the mock cannot receive it), so this checks the form, its error message and the layout.
for (const theme of ["light", "dark"] as const) {
  test(`provider keys: Azure only form at 390 px in ${theme} mode`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.goto("/credentials");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Provider keys");
    await expect(page.getByText("Add your Azure key")).toBeVisible();
    await expect(page.getByLabel("Provider", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("AWS region")).toHaveCount(0);
    for (const word of ["Bedrock", "Anthropic", "Gemini", "DeepSeek"]) await expect(page.getByRole("main")).not.toContainText(word);

    // a wrong endpoint is explained on the page, nothing is sent to the gateway
    await page.getByLabel("API key").fill("azure-key-1234567890");
    await page.getByLabel("Endpoint URL").fill("https://example.com");
    await page.getByRole("button", { name: "Save key" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /endpoint of your Azure resource/i })).toBeVisible();

    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  });
}
