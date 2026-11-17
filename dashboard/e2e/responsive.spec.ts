import { expect, test } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

const OWNER = "dash-owner@gateway.local";
test.beforeAll(async () => { await ensureUser(OWNER); });

// Every page must fit the screen: no sideways page scroll (wide tables scroll inside their own box), and a visible title.
const PAGES: [string, RegExp][] = [
  ["/", /organization/], ["/projects", /^Projects$/], ["/keys", /^API keys$/], ["/playground", /^Playground$/], ["/credentials", /^Provider keys$/],
  ["/models", /^Models$/], ["/agents", /^Agents$/], ["/prompts", /^Prompts$/], ["/datasets", /^Datasets$/], ["/rules", /^Model rules$/], ["/savings", /^Savings$/], ["/billing", /^Billing$/], ["/members", /^Members$/], ["/settings", /^Settings$/], ["/help", /^Help$/],
];

for (const [w, h, label] of [[390, 844, "phone"], [820, 1180, "tablet"]] as const) {
  test(`${label}: every page fits the screen in light and dark`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => localStorage.setItem("gw-theme", t), theme);
      for (const [path, title] of PAGES) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 }).first()).toHaveText(title);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `${label} ${theme} ${path} scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(0);
      }
    }
  });
}
