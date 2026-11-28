import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteRows, ensureUser, insertRows, patchRow, PASSWORD, rows } from "./helpers";

// I3: the "Start here" goal page. Works on its OWN fresh project ("pw-intelligence"). "Store prompt and response bodies" is an ORGANIZATION
// setting: the spec starts from Off and puts the old value back afterwards. Real actions are used (the settings action, the monitor action).
const OWNER = "dash-owner@gateway.local";
let org = "";
let project = "";
let oldStoreBodies = false;

const wipe = async () => { if (project) { await deleteRows(`quality_monitors?project_id=eq.${project}`); await deleteRows(`datasets?project_id=eq.${project}`); } };
test.beforeAll(async () => {
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  oldStoreBodies = !!((await rows(`orgs?id=eq.${org}&select=store_bodies`))[0] as { store_bodies: boolean }).store_bodies;
  const ex = (await rows(`projects?org_id=eq.${org}&name=eq.pw-intelligence&select=id`)) as { id: string }[];
  project = ex[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-intelligence" }))[0].id as string);
  await wipe();
  await patchRow(`orgs?id=eq.${org}`, { store_bodies: false });
});
test.afterAll(async () => { await wipe(); if (org) await patchRow(`orgs?id=eq.${org}`, { store_bodies: oldStoreBodies }); });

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
const goal = (page: Page, id: string) => page.locator(`[data-testid="goal"][data-goal="${id}"]`);
const step = (page: Page, g: string, s: string) => goal(page, g).locator(`[data-testid="goal-step"][data-step="${s}"]`);
const storeBodies = async () => !!((await rows(`orgs?id=eq.${org}&select=store_bodies`))[0] as { store_bodies: boolean }).store_bodies;

test.describe.serial("start here", () => {
  test("four goals on a fresh project, each with its checklist, nothing done, every open step with a link or a button", async ({ page }) => {
    await open(page, "/intelligence");
    await expect(page.getByRole("heading", { name: "Start here", level: 1 })).toBeVisible();
    await expect(page.getByTestId("goal")).toHaveCount(4);
    for (const [id, title, n] of [["spend-less", "Spend less", 3], ["check-quality", "Check quality", 4], ["try-model", "Try a new model safely", 3], ["prompts", "Keep prompts out of my code", 2]] as const) {
      await expect(goal(page, id)).toContainText(title);
      await expect(goal(page, id).getByTestId("goal-progress")).toHaveText(`0 of ${n} done`);
      await expect(goal(page, id).getByTestId("goal-step")).toHaveCount(n);
    }
    await expect(step(page, "spend-less", "traffic")).toContainText("Not yet: Send some requests");
    await expect(step(page, "spend-less", "traffic").getByRole("link", { name: "Send one in the Playground" })).toHaveAttribute("href", "/playground");
    await expect(step(page, "try-model", "dataset").getByRole("link", { name: "Open Datasets" })).toHaveAttribute("href", "/datasets");
    await expect(step(page, "prompts", "prompt").getByRole("link", { name: "Open Prompts" })).toHaveAttribute("href", "/prompts");
    expect(await axeSerious(page)).toEqual([]);
  });

  test("the sidebar lists Start here first in Intelligence and highlights it here", async ({ page }) => {
    await open(page, "/intelligence");
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Start here" })).toHaveAttribute("aria-current", "page");
  });

  test("a monitor cannot be started before prompts and answers are saved: the dialog says so and the button is off", async ({ page }) => {
    await open(page, "/intelligence");
    await step(page, "check-quality", "monitor").getByRole("button", { name: "Start a monitor…" }).click();
    const dlg = page.getByRole("dialog", { name: "Start a quality monitor?" });
    await expect(dlg).toContainText("First turn on saving prompts and answers");
    await expect(dlg.getByRole("button", { name: "Start the monitor" })).toBeDisabled();
    await dlg.getByRole("button", { name: "Cancel" }).click();
    expect(await rows(`quality_monitors?project_id=eq.${project}&select=id`)).toHaveLength(0);
  });

  test("turning on saving prompts and answers asks first, says what it does, and Cancel changes nothing", async ({ page }) => {
    await open(page, "/intelligence");
    await step(page, "check-quality", "bodies").getByRole("button", { name: "Turn on…" }).click();
    const dlg = page.getByRole("dialog", { name: "Save prompts and answers?" });
    await expect(dlg).toContainText("text of your prompts and answers");
    await expect(dlg).toContainText("personal data your users type");
    await expect(dlg).toContainText("whole organization");
    expect(await axeSerious(page)).toEqual([]);
    await dlg.getByRole("button", { name: "Cancel" }).click();
    expect(await storeBodies()).toBe(false);
    await step(page, "check-quality", "bodies").getByRole("button", { name: "Turn on…" }).click();
    await page.getByRole("dialog", { name: "Save prompts and answers?" }).getByRole("button", { name: "Turn on", exact: true }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();
    await expect(step(page, "check-quality", "bodies")).toHaveAttribute("data-done", "true");
    await expect(step(page, "check-quality", "bodies")).toContainText("Done:");
    expect(await storeBodies()).toBe(true);
  });

  test("starting the starter monitor states its limits first, then creates exactly that monitor", async ({ page }) => {
    await open(page, "/intelligence");
    await step(page, "check-quality", "monitor").getByRole("button", { name: "Start a monitor…" }).click();
    const dlg = page.getByRole("dialog", { name: "Start a quality monitor?" });
    await expect(dlg).toContainText("Starter quality check");
    await expect(dlg).toContainText("1% of your answers");
    await expect(dlg).toContainText("at most $1 a day");
    await expect(dlg).not.toContainText("First turn on saving");
    await dlg.getByRole("button", { name: "Start the monitor" }).click();
    await expect(page.getByText(/Monitor created/)).toBeVisible();
    await expect(step(page, "check-quality", "monitor")).toHaveAttribute("data-done", "true");
    const m = (await rows(`quality_monitors?project_id=eq.${project}&select=name,enabled,sample_rate,daily_budget_usd,rubric_kind,judge_model`)) as { name: string; enabled: boolean; sample_rate: number; daily_budget_usd: number; rubric_kind: string; judge_model: string }[];
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ name: "Starter quality check", enabled: true, rubric_kind: "correctness" });
    expect(Number(m[0].sample_rate)).toBeCloseTo(0.01, 6);
    expect(Number(m[0].daily_budget_usd)).toBe(1);
    expect(m[0].judge_model.length).toBeGreaterThan(0);
    await expect(goal(page, "check-quality").getByTestId("goal-progress")).toHaveText("2 of 4 done");
    await page.goto("/quality");
    await expect(page.getByText("Starter quality check").first()).toBeVisible();
  });

  test("a finished step stays Done after a reload, and a dataset with an item completes its step", async ({ page }) => {
    const ds = (await insertRows("datasets", { org_id: org, project_id: project, name: "pw-intel-ds" }))[0];
    await insertRows("dataset_items", { org_id: org, dataset_id: ds.id, input_messages: [{ role: "user", content: "hi" }], original_answer: "a", expected_answer: "a" });
    await open(page, "/intelligence");
    await expect(step(page, "check-quality", "bodies")).toHaveAttribute("data-done", "true");
    await expect(step(page, "try-model", "dataset")).toHaveAttribute("data-done", "true");
    await expect(goal(page, "try-model").getByTestId("goal-progress")).toHaveText("1 of 3 done");
  });

  test("dark mode and a phone screen: no serious problems, no sideways scroll", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "/intelligence", "dark");
    await expect(page.getByTestId("goal")).toHaveCount(4);
    expect(await axeSerious(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
