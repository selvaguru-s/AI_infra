import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Phase 5 F5: build a training dataset from the Training data page. Needs the dev stack (builderworker runs in it). Works on its OWN
// project ("pw-training-build") so nothing real is touched.
const OWNER = "dash-owner@gateway.local";
let org = "";
let project = "";
const MODEL = "f5-model";

async function seed() {
  const lines: string[] = [];
  for (let i = 0; i < 12; i++) {
    const ts = new Date(Date.now() - (i + 1) * 60_000).toISOString().replace("T", " ").replace("Z", "").slice(0, 23);
    lines.push(JSON.stringify({
      request_id: `req_${(i + 1).toString(16).padStart(24, "0")}`, created_at: ts, org_id: org, project_id: project, api: "chat", stream: false, model: MODEL, provider: "azure-openai",
      use_case: i % 2 ? "qa" : "support", prompt_tokens: 10, completion_tokens: 5,
      messages: JSON.stringify([{ role: "user", content: `unique question ${i} ${"word".repeat(i + 1)} ${i * 37} about topic number ${i * 11}` }]),
      answer: `unique answer ${i} with its own words ${i * 53}`, mask_counts: { email: 1 },
    }));
  }
  await chExec("INSERT INTO gateway.training_samples FORMAT JSONEachRow", lines.join("\n"));
}
async function wipe() {
  await chExec(`ALTER TABLE gateway.training_samples DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`);
  await deleteRows(`dataset_builds?project_id=eq.${project}`);
  await deleteRows(`datasets?project_id=eq.${project}`);
}

test.beforeAll(async () => {
  test.skip(!(await chUp()), "ClickHouse is not running");
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-training-build&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-training-build" }))[0].id as string);
  await wipe();
  await seed();
});
test.afterAll(async () => { if (project) await wipe(); });

async function open(page: Page, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.context().addCookies([{ name: "gw_project", value: project, url: "http://localhost:3000" }, { name: "gw_org", value: org, url: "http://localhost:3000" }]);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.goto(`/training?model=${MODEL}`);
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const settled = (dlg: import("@playwright/test").Locator) => dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));

test.describe.serial("build a training dataset", () => {
  for (const [theme, width] of [["light", 1280], ["dark", 1280], ["light", 390]] as const) {
    test(`the dialog explains itself, checks the form inside the dialog, and passes axe: ${theme} at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, theme);
      await page.getByRole("button", { name: "Build training dataset" }).click();
      const dlg = page.getByRole("dialog", { name: "Build a training dataset" });
      await expect(dlg).toBeVisible();
      await expect(dlg).toContainText("Uses the samples this page is showing");
      await expect(dlg.getByRole("switch", { name: "Hold back 10% for testing" })).toHaveAttribute("aria-checked", "true");
      await expect(dlg.getByText("Hold back 10% for testing: On")).toBeVisible();
      await settled(dlg);
      expect(await axeSerious(page)).toEqual([]);
      // a mistake is explained inside the dialog and nothing is sent
      await dlg.getByLabel(/Most examples/).fill("0");
      await dlg.getByRole("button", { name: "Start build" }).click();
      await expect(dlg.getByRole("alert")).toContainText("whole number from 1 to 20,000");
      await expect(page.getByTestId("build-row")).toHaveCount(0);
    });
  }

  test("a build runs to the end: status, result link, health report, held-out marks, then version 2", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Build training dataset" }).click();
    const dlg = page.getByRole("dialog", { name: "Build a training dataset" });
    await dlg.getByLabel("Dataset name").fill("pw-build");
    await dlg.getByRole("button", { name: "Start build" }).click();
    await expect(dlg).toBeHidden();
    const row = page.getByTestId("build-row").first();
    await expect(row).toContainText("pw-build");
    await expect(row.locator("[data-status=done]")).toBeVisible({ timeout: 60_000 }); // the page refreshes itself while the build runs
    await expect(row).toContainText("12 examples kept of 12");
    await row.getByRole("link", { name: "Open dataset and report" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("pw-build v1");
    const report = page.getByTestId("health-report");
    await expect(report).toContainText("12 samples looked at, 12 kept");
    await expect(report).toContainText("Nothing was left out.");
    await expect(report).toContainText("Masked before saving: 12 emails.");
    await expect(report).toContainText("Fewer than 100 examples");
    await expect(page.getByTestId("dataset-size")).toHaveText("12 items");
    const held = await page.getByText("Held out", { exact: true }).count();
    expect(held).toBeGreaterThanOrEqual(1);
    expect(await axeSerious(page)).toEqual([]);
    // the same name again is version 2
    await page.goto(`/training?model=${MODEL}`);
    await page.getByRole("button", { name: "Build training dataset" }).click();
    const dlg2 = page.getByRole("dialog", { name: "Build a training dataset" });
    await dlg2.getByLabel("Dataset name").fill("pw-build");
    await dlg2.getByLabel(/Most examples/).fill("5");
    await dlg2.getByRole("button", { name: "Start build" }).click();
    const second = page.getByTestId("build-row").first();
    await expect(second.locator("[data-status=done]")).toBeVisible({ timeout: 60_000 });
    await expect(second).toContainText("5 examples kept of 12");
    await second.getByRole("link", { name: "Open dataset and report" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("pw-build v2");
    await expect(page.getByTestId("health-report")).toContainText("7 did not fit under the limit");
    await expect(page.getByText("Versions:")).toContainText("v1");
  });

  test("a build can be removed from the list; the dataset stays", async ({ page }) => {
    await open(page);
    const before = await page.getByTestId("build-row").count();
    expect(before).toBeGreaterThanOrEqual(2);
    await page.getByRole("button", { name: /Remove build pw-build from the list/ }).first().click();
    await expect(page.getByTestId("build-row")).toHaveCount(before - 1);
    await page.goto("/datasets");
    await expect(page.getByRole("main")).toContainText("pw-build");
  });
});
