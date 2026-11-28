import { expect, test } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

// The sidebar (F21): the own-model feature is its own section, apart from Intelligence. The two features share code and the Datasets page, so that page is
// listed under both sections, and the command menu lists each page once.
const OWNER = "dash-owner@gateway.local";
test.beforeAll(async () => { await ensureUser(OWNER); });

async function signIn(page: import("@playwright/test").Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

/** The sidebar as [section title, link texts] pairs. */
const sections = (page: import("@playwright/test").Page) => page.getByRole("navigation", { name: "Main" }).evaluate((nav) =>
  Array.from(nav.querySelectorAll('[data-sidebar="group"]')).map((g) => [g.querySelector('[data-sidebar="group-label"]')?.textContent ?? "", Array.from(g.querySelectorAll("a")).map((a) => a.textContent?.trim() ?? "")] as [string, string[]]));

test("Own models is a section of its own, with Datasets under both it and Intelligence", async ({ page }) => {
  await signIn(page);
  await page.goto("/datasets");
  const s = await sections(page);
  expect(s.map(([t]) => t)).toEqual(["", "Build", "Intelligence", "Own models", "Monitor", "Account"]);
  const of = (t: string) => s.find(([x]) => x === t)![1];
  expect(of("Own models")).toEqual(["Training data", "Datasets", "Own models"]);
  expect(of("Intelligence")).toEqual(["Start here", "Agents", "Prompts", "Datasets", "Evaluations", "Quality", "Model rules", "Auto routing", "Savings", "Recommendations"]);
  // one page, two entries: both are the current page
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Datasets" })).toHaveCount(2);
  for (const l of await nav.getByRole("link", { name: "Datasets" }).all()) await expect(l).toHaveAttribute("aria-current", "page");
  // the own-model pages highlight inside their own section only
  await page.goto("/own-models");
  await expect(nav.getByRole("link", { name: "Own models", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("link", { name: "Training data" })).not.toHaveAttribute("aria-current", "page");
});

test("the command menu and Help list Datasets once", async ({ page }) => {
  await signIn(page);
  await page.keyboard.press("Control+k");
  const dlg = page.getByRole("dialog", { name: "Search" });
  await expect(dlg).toBeVisible();
  await dlg.getByRole("option", { name: "Datasets" }).first().waitFor();
  await expect(dlg.getByRole("option", { name: "Datasets" })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.goto("/help");
  await expect(page.getByRole("main").getByRole("link", { name: "Datasets", exact: true })).toHaveCount(1);
});

test("on a phone the menu shows the new section", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await signIn(page);
  await page.getByRole("button", { name: /menu/i }).first().click();
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByText("Own models", { exact: true }).first()).toBeVisible();
  await expect(nav.getByRole("link", { name: "Training data" })).toBeVisible();
});
