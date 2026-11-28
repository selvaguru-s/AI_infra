import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteRows, ensureUser, insertRows, patchRow, PASSWORD, rows } from "./helpers";

// I2: the "What this page still needs" card. Works on its OWN fresh project ("pw-readiness": no traffic, no keys, no datasets, no monitors).
// "Store prompt and response bodies" is an ORGANIZATION setting: the spec sets it for the checks and puts the old value back afterwards.
const OWNER = "dash-owner@gateway.local";
let org = "";
let project = "";
let oldStoreBodies = false;

test.beforeAll(async () => {
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  oldStoreBodies = !!((await rows(`orgs?id=eq.${org}&select=store_bodies`))[0] as { store_bodies: boolean }).store_bodies;
  const ex = (await rows(`projects?org_id=eq.${org}&name=eq.pw-readiness&select=id`)) as { id: string }[];
  project = ex[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-readiness" }))[0].id as string);
  await deleteRows(`datasets?project_id=eq.${project}`);
  await deleteRows(`quality_monitors?project_id=eq.${project}`);
  await patchRow(`orgs?id=eq.${org}`, { store_bodies: false });
});
test.afterAll(async () => {
  if (project) await deleteRows(`datasets?project_id=eq.${project}`);
  if (org) await patchRow(`orgs?id=eq.${org}`, { store_bodies: oldStoreBodies });
});

async function open(page: Page, path: string, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.context().addCookies([{ name: "gw_project", value: project, url: "http://localhost:3000" }, { name: "gw_org", value: org, url: "http://localhost:3000" }]);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.goto(path);
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const card = (page: Page) => page.getByTestId("readiness");

test.describe.serial("what this page still needs", () => {
  test("agents: a project without a key is told to create one, with a link", async ({ page }) => {
    await open(page, "/agents");
    await expect(card(page)).toContainText("An API key in this project");
    await expect(card(page)).toContainText("0 keys");
    await expect(card(page).getByRole("link", { name: "Create an API key" })).toHaveAttribute("href", "/keys");
  });

  test("datasets: bodies Off and no traffic are two open steps; each says Not yet in words", async ({ page }) => {
    await open(page, "/datasets");
    const steps = card(page).getByTestId("readiness-step");
    await expect(steps).toHaveCount(2);
    await expect(steps.nth(0)).toContainText("Not yet: Store prompt and response bodies is Off");
    await expect(steps.nth(0)).toContainText("Uploading a file does not");
    await expect(steps.nth(0).getByRole("link", { name: "Turn it on in Settings" })).toHaveAttribute("href", "/settings");
    await expect(steps.nth(1)).toContainText("0 so far");
    expect(await axeSerious(page)).toEqual([]);
  });

  test("turning bodies on marks that step Done while the card stays for the open one", async ({ page }) => {
    await patchRow(`orgs?id=eq.${org}`, { store_bodies: true });
    await open(page, "/datasets");
    const steps = card(page).getByTestId("readiness-step");
    await expect(steps.nth(0)).toContainText("Done: Store prompt and response bodies is On");
    await expect(steps.nth(0)).toHaveAttribute("data-done", "true");
    await expect(steps.nth(1)).toHaveAttribute("data-done", "false");
  });

  test("quality, routing and advisor show their own steps", async ({ page }) => {
    await open(page, "/quality");
    await expect(card(page)).toContainText("A quality monitor that is switched on");
    await expect(card(page)).toContainText("Use the “Add monitor” button at the top of this page.");
    await page.goto("/routing");
    await expect(card(page)).toContainText("A request sent with model “auto”");
    await expect(card(page)).toContainText("0 so far");
    await page.goto("/advisor");
    await expect(card(page)).toContainText("At least 20 answered requests");
    await expect(card(page)).toContainText("scored answers of your own");
  });

  test("evals: no dataset is an open step; once a dataset has an item the card is gone", async ({ page }) => {
    await open(page, "/evals");
    await expect(card(page)).toContainText("A dataset with at least one test case");
    await expect(card(page).getByRole("link", { name: "Make a dataset" })).toHaveAttribute("href", "/datasets");
    const ds = (await insertRows("datasets", { org_id: org, project_id: project, name: "pw-ready-ds" }))[0];
    await insertRows("dataset_items", { org_id: org, dataset_id: ds.id, input_messages: [{ role: "user", content: "hi" }], original_answer: "hello", expected_answer: "hello" });
    await page.goto("/evals");
    await expect(page.getByRole("heading", { name: "Evaluations", level: 1 })).toBeVisible();
    await expect(card(page)).toHaveCount(0);
  });

  test("rules and prompts show no card (they need nothing first)", async ({ page }) => {
    await open(page, "/rules");
    await expect(page.getByRole("heading", { name: "Model rules", level: 1 })).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    await page.goto("/prompts");
    await expect(page.getByRole("heading", { name: "Prompts", level: 1 })).toBeVisible();
    await expect(card(page)).toHaveCount(0);
  });

  test("dark mode and a phone screen: no serious problems, no sideways scroll", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "/datasets", "dark");
    await expect(card(page)).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
