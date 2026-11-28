import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Phase 5 F22: adding a training dataset inside the own-model wizard (own file, build from traffic) and the "Use for own model" link on /training.
// Works on its OWN project ("pw-own-upload"); everything it creates is removed afterwards.
const OWNER = "dash-owner@gateway.local";
let org = "";
let project = "";

async function wipe() {
  if (project) {
    await deleteRows(`own_model_requests?project_id=eq.${project}`);
    await deleteRows(`dataset_builds?project_id=eq.${project}`);
    await deleteRows(`datasets?project_id=eq.${project}`);
    await deleteRows(`project_training_settings?project_id=eq.${project}`);
  }
  await deleteRows("tunable_base_models?hf_repo=like.pw-up/*");
}

test.beforeAll(async () => {
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-own-upload&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-own-upload" }))[0].id as string);
  await wipe();
  await insertRows("tunable_base_models", [{ hf_repo: "pw-up/Tiny-1B", display_name: "PW Upload Tiny", params_b: 1.5, context_length: 8192, good_for: [], min_examples: 3, max_examples: 100,
    train_price_usd_per_1k: 2, input_price_per_1m: 0.4, output_price_per_1m: 1.2, license: "MIT", license_url: "https://example.com/license", license_checked_at: "2026-11-28", enabled: true }]);
});
test.afterAll(async () => { await wipe(); });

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
const chat = (i: number) => JSON.stringify({ messages: [{ role: "system", content: "Be brief." }, { role: "user", content: `question ${i}` }, { role: "assistant", content: `answer ${i}` }], label: "support" });
const file = (lines: string[]) => ({ name: "mine.jsonl", mimeType: "application/jsonl", buffer: Buffer.from(lines.join("\n")) });

test.describe.serial("own model: add a training dataset in the wizard", () => {
  test("with no dataset the wizard offers to build or add a file, and says collection is off", async ({ page }) => {
    await open(page, "/own-models/new");
    await expect(page.getByTestId("add-dataset")).toContainText("Add a training dataset");
    await expect(page.getByTestId("build-here")).toContainText("Collection is Off for this project");
    await expect(page.getByTestId("upload-here")).toContainText("We do not mask personal data in your own file");
    await expect(page.getByText("2. What do you want?")).toHaveCount(0); // the other steps wait for a dataset
    expect(await axeSerious(page)).toEqual([]);
  });

  test("a file with problems lists them by line and creates nothing", async ({ page }) => {
    await open(page, "/own-models/new");
    await page.getByLabel("Training file").setInputFiles(file([chat(1), "not json", JSON.stringify({ messages: [{ role: "user", content: "only a question" }] })]));
    await expect(page.getByTestId("upload-errors")).toContainText("Line 2: Not valid JSON.");
    await expect(page.getByTestId("upload-errors")).toContainText("Line 3:");
    await expect(page.getByRole("button", { name: "Add file as training dataset" })).toBeDisabled();
    expect(await rows(`datasets?project_id=eq.${project}&select=id`)).toHaveLength(0);
  });

  test("a good file becomes a training dataset that is selected, and the request can be sent", async ({ page }) => {
    await open(page, "/own-models/new");
    await page.getByLabel("Training file").setInputFiles(file(Array.from({ length: 12 }, (_, i) => chat(i + 1))));
    await expect(page.getByLabel("Dataset name").last()).toHaveValue("mine");
    await page.getByRole("button", { name: "Add file as training dataset" }).click();
    await expect(page).toHaveURL(/\/own-models\/new\?dataset=[0-9a-f-]{36}$/);
    await expect(page.getByRole("radio", { name: /mine v1/ })).toBeChecked();
    await expect(page.getByText(/for training, \d+ held back for testing/)).toBeVisible();
    await expect(page.getByText("Note: Uploaded by you. The gateway did not mask personal data")).toBeVisible();
    const ds = (await rows(`datasets?project_id=eq.${project}&select=purpose,size,source`)) as { purpose: string; size: number; source: { kind: string } }[];
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ purpose: "training", size: 12, source: { kind: "upload", file_name: "mine.jsonl" } });
    expect(await axeSerious(page)).toEqual([]);
    await page.getByLabel("Name of your model").fill("pw-upload-bot");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page).toHaveURL(/\/own-models\/[0-9a-f-]{36}$/);
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
  });

  test("the wizard starts on the dataset with the most examples, never an empty one", async ({ page }) => {
    // "aaa-empty" sorts first by name and has no examples: it used to be the pre-selected one
    await insertRows("datasets", { org_id: org, project_id: project, name: "aaa-empty", purpose: "training", report: { read: 0, kept: 0, train: 0, held_out: 0, removed: {}, warnings: [] } });
    await open(page, "/own-models/new");
    await expect(page.getByRole("radio", { name: /mine v1/ })).toBeChecked();
    await expect(page.getByRole("radio", { name: /aaa-empty v1/ })).not.toBeChecked();
    await expect(page.getByText("0 for training, 0 held back for testing")).toBeVisible();   // the empty one is still listed, with its numbers
    await deleteRows(`datasets?project_id=eq.${project}&name=eq.aaa-empty`);
  });

  test("the same name is refused with a plain message", async ({ page }) => {
    await open(page, "/own-models/new");
    await page.getByLabel("Training file").setInputFiles(file([chat(1), chat(2), chat(3)]));
    await page.getByLabel("Dataset name").last().fill("mine");
    await page.getByRole("button", { name: "Add file as training dataset" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "already exists" })).toBeVisible();
  });

  test("with collection on, Build dataset queues a build here", async ({ page }) => {
    await insertRows("project_training_settings", { project_id: project, org_id: org, collect: true, accepted_terms_version: 1, accepted_at: new Date().toISOString() });
    await open(page, "/own-models/new");
    await page.getByTestId("build-here").getByLabel("Dataset name").fill("pw-traffic");
    await page.getByRole("button", { name: "Build dataset" }).click();
    await expect(page.getByTestId("build-here")).toContainText(/Build started|Building/);
    await expect.poll(async () => (await rows(`dataset_builds?project_id=eq.${project}&name=eq.pw-traffic&select=id`)).length).toBe(1);
  });

  test("a finished build on /training links to the wizard with its dataset chosen", async ({ page }) => {
    const ds = (await rows(`datasets?project_id=eq.${project}&name=eq.mine&select=id`))[0] as { id: string };
    await insertRows("dataset_builds", { org_id: org, project_id: project, name: "pw-done-build", status: "done", dataset_id: ds.id, report: { read: 12, kept: 12, removed: {} } });
    await open(page, "/training");
    const row = page.getByTestId("build-row").filter({ hasText: "pw-done-build" });
    await row.getByRole("link", { name: "Use for own model" }).click();
    await expect(page).toHaveURL(new RegExp(`/own-models/new\\?dataset=${ds.id}$`));
    await expect(page.getByRole("radio", { name: /mine v1/ })).toBeChecked();
  });

  test("dark mode and a phone screen have no serious problems and no sideways scroll", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "/own-models/new", "dark");
    await expect(page.getByTestId("add-dataset")).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
