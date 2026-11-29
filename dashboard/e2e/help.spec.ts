import { expect, test } from "@playwright/test";
import { ensureUser, PASSWORD } from "./helpers";

const OWNER = "dash-owner@gateway.local";

test.beforeAll(async () => { await ensureUser(OWNER); });

test("every page explains itself, the note can be hidden for good, and the Help page lists the words", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("gw-help-off:")).forEach((k) => localStorage.removeItem(k)));

  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "API keys" }).click();
  const note = page.getByTestId("page-help");
  await expect(note).toContainText("Your app sends this key with every request");
  await page.getByRole("button", { name: "Hide the help note for API keys" }).click();
  await expect(note).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "API keys" })).toBeVisible();
  await expect(page.getByTestId("page-help")).toHaveCount(0); // stays hidden after a reload
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Logs" }).click();
  await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible(); // the real page, not just its loading skeleton (navigations queue behind it)
  await expect(page.getByTestId("page-help")).toContainText("Every request your apps made"); // other pages still show theirs

  await page.goto("/help"); // the top bar button now goes to the docs; the Help page is still reachable from each page note ("More help")
  await expect(page.getByRole("heading", { name: "Help" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Words you will see" })).toBeVisible();
  await expect(page.getByText("Failover", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Playground" }).first()).toBeVisible();
  // the Help page points to the public documentation
  await page.getByTestId("docs-link").getByRole("link", { name: "Read the documentation" }).click();
  await expect(page).toHaveURL(/\/docs$/);
  await expect(page.getByRole("heading", { name: "AI Gateway documentation", level: 1 })).toBeVisible();
});

test("technical words explain themselves on hover", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.goto("/credentials");
  await expect(page.getByRole("heading", { name: "Provider keys" })).toBeVisible();
  const word = page.getByText("BYOK", { exact: true });
  const box = (await word.boundingBox())!;
  // real mouse movement (react-aria opens tooltips on pointer events, which a one-shot locator.hover() does not produce)
  await page.mouse.move(5, 5);
  await page.mouse.move(box.x + box.width / 2 - 8, box.y + box.height / 2, { steps: 5 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await expect(page.getByRole("tooltip")).toContainText("You add your own account keys");
  // and it works from the keyboard too
  await page.mouse.move(5, 5);
  await word.focus();
  await expect(page.getByRole("tooltip")).toContainText("You add your own account keys");
});
