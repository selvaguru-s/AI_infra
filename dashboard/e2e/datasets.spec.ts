import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, patchRow, rows } from "./helpers";

// Module 3.8b: datasets UI. A 500-row sample from logs is created and re-read; bad JSONL lines are reported; items are edited;
// a frozen dataset is read-only; "Save as dataset item" works from Compare.
const OWNER = "dash-owner@gateway.local";
const ORG = "Datasets UI e2e";
const N = 520;
let orgId = "", projectId = "", sampleId = "", uploadId = "", uploadV2 = "";
const seeded = new Set<string>();
const rid = (n: number) => `req_${(0xd5000 + n).toString(16).padStart(24, "0")}`;
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

async function signInToOrg(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  const orgBtn = page.getByRole("combobox", { name: /Organization/ });
  if (!(await orgBtn.isVisible({ timeout: 15_000 }).catch(() => false))) await page.reload();
  await orgBtn.click();
  await page.getByRole("option", { name: ORG, exact: true }).click();
  await expect(page.getByRole("combobox", { name: /Organization/ })).toContainText(ORG);
}

const GOOD = [
  JSON.stringify({ input: "Where is my order?", expected_answer: "Ask for the order number.", label: "shipping" }),
  JSON.stringify({ messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "How do I get a refund?" }], label: "refund" }),
  JSON.stringify({ input: "Cancel my plan", expected: "Explain the cancel page." }),
];

test.describe.serial("datasets", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "request_bodies", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an organization, a project and stored traffic", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Datasets project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as { id: string }[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const now = Date.now();
    const reqs: string[] = [], bodies: string[] = [];
    for (let i = 1; i <= N; i++) {
      const ts = fmt(new Date(now - i * 2000)), id = rid(i);
      seeded.add(id);
      reqs.push(JSON.stringify({ request_id: id, created_at: ts, org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000d5d5", key_prefix: "gw_live_ds01", api: "chat", model_requested: "gpt-5-mini", model: "gpt-5-mini",
        provider: "openai", credential_source: "platform", status: 200, prompt_tokens: 10, completion_tokens: 5, cost_usd: "0.00001000", latency_ms: 20, attempts: 1, cache: "miss", tags: {}, source: "app" }));
      bodies.push(JSON.stringify({ request_id: id, created_at: ts, org_id: orgId, project_id: projectId, request_body: JSON.stringify({ model: "gpt-5-mini", messages: [{ role: "system", content: "Be brief." }, { role: "user", content: `question ${i}` }] }),
        response_body: JSON.stringify({ choices: [{ message: { role: "assistant", content: `answer ${i}` } }] }), truncated: false }));
    }
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", reqs.join("\n"));
    await chExec("INSERT INTO gateway.request_bodies SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", bodies.join("\n"));
  });

  test("a sample of 500 is refused while bodies are not stored, then created and re-read", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Datasets" }).click();
    await expect(page.getByRole("heading", { name: "Datasets", level: 1 })).toBeVisible();
    await expect(page.getByText("No datasets yet")).toBeVisible();
    await page.getByRole("button", { name: "New dataset" }).click();
    await page.getByLabel("Name", { exact: true }).fill("sample-500");
    await page.getByLabel(/How many requests/).fill("500");
    await page.getByRole("button", { name: "Create dataset" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "not being stored" })).toBeVisible();
    expect(await rows(`datasets?org_id=eq.${orgId}&select=id`)).toHaveLength(0);

    expect(await patchRow(`orgs?id=eq.${orgId}`, { store_bodies: true })).toBeLessThan(300);
    await page.getByRole("button", { name: "Create dataset" }).click();
    await expect(page).toHaveURL(/\/datasets\/[0-9a-f-]{36}$/, { timeout: 60_000 });
    await expect(page.getByRole("heading", { name: "sample-500 v1" })).toBeVisible();
    await expect(page.getByTestId("dataset-size")).toHaveText("500 items");
    await expect(page.getByTestId("item-row")).toHaveCount(50);
    await expect(page.getByTestId("page-info")).toContainText("Page 1 of 10");
    sampleId = page.url().split("/").pop()!;

    // re-read from the database: 500 distinct items, all from the seeded requests of this project
    const items = (await rows(`dataset_items?dataset_id=eq.${sampleId}&select=source_request_id,original_answer,input_messages&limit=1000`)) as { source_request_id: string; original_answer: string; input_messages: { role: string }[] }[];
    expect(items).toHaveLength(500);
    expect(new Set(items.map((i) => i.source_request_id)).size).toBe(500);
    for (const i of items) { expect(seeded.has(i.source_request_id)).toBe(true); expect(i.original_answer).toMatch(/^answer \d+$/); expect(i.input_messages[0].role).toBe("system"); }
    const [d] = (await rows(`datasets?id=eq.${sampleId}&select=size,source,frozen`)) as { size: number; source: { kind: string; size: number; seed: number }; frozen: boolean }[];
    expect(d.size).toBe(500);
    expect(d.source).toMatchObject({ kind: "logs", size: 500 });
    expect(d.frozen).toBe(false);

    await page.getByRole("link", { name: "Next" }).click();
    await expect(page).toHaveURL(/page=2/);
    await expect(page.getByTestId("page-info")).toContainText("Page 2 of 10");
    await page.goto(`/datasets/${sampleId}?page=10`);
    await expect(page.getByTestId("item-row")).toHaveCount(50);
    await page.goto("/datasets");
    await expect(page.locator('[data-testid="dataset-row"][data-name="sample-500"]')).toHaveAttribute("data-size", "500");
  });

  test("a JSONL file with bad lines is reported line by line and creates nothing; a clean file works", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/datasets");
    await page.getByRole("button", { name: "New dataset" }).click();
    await page.getByRole("button", { name: "Upload a file" }).click();
    await page.getByLabel("Name", { exact: true }).fill("upload-set");
    await page.getByLabel("JSONL text").fill([GOOD[0], "this is not json", GOOD[1], JSON.stringify({ foo: 1 }), GOOD[2]].join("\n"));
    await expect(page.getByTestId("jsonl-preview")).toHaveText("3 test cases ready, 2 lines with problems.");
    await expect(page.getByTestId("line-errors")).toContainText("Line 2: Not valid JSON.");
    await expect(page.getByTestId("line-errors")).toContainText("Line 4: Needs a 'messages' list or an 'input' text.");
    await page.getByRole("button", { name: "Create dataset" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "2 lines could not be read. Nothing was created." })).toBeVisible();
    expect(await rows(`datasets?org_id=eq.${orgId}&name=eq.upload-set&select=id`)).toHaveLength(0);

    await page.getByLabel("JSONL text").fill("");
    await page.getByLabel("File (optional)").setInputFiles({ name: "cases.jsonl", mimeType: "application/json", buffer: Buffer.from(GOOD.join("\n")) });
    await expect(page.getByTestId("jsonl-preview")).toHaveText("3 test cases ready.");
    await page.getByRole("button", { name: "Create dataset" }).click();
    await expect(page).toHaveURL(/\/datasets\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "upload-set v1" })).toBeVisible();
    await expect(page.getByTestId("dataset-size")).toHaveText("3 items");
    await expect(page.getByText("Uploaded file")).toBeVisible();
    uploadId = page.url().split("/").pop()!;
    const items = (await rows(`dataset_items?dataset_id=eq.${uploadId}&select=expected_answer,label,source_request_id&order=created_at`)) as { expected_answer: string | null; label: string | null; source_request_id: string | null }[];
    expect(items.map((i) => i.expected_answer)).toEqual(["Ask for the order number.", null, "Explain the cancel page."]);
    expect(items.map((i) => i.label)).toEqual(["shipping", "refund", null]);
    expect(items.every((i) => i.source_request_id === null)).toBe(true);
  });

  test("edit an item and exclude another", async ({ page }) => {
    await signInToOrg(page);
    await page.goto(`/datasets/${uploadId}`);
    await page.getByRole("button", { name: /^Edit: How do I get a refund/ }).click();
    await expect(page.getByTestId("item-messages")).toContainText("[system]");
    await page.getByLabel("Answer we want").fill("Point to the refunds page.");
    await page.getByLabel("Label", { exact: true }).fill("refunds");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    await page.getByRole("switch", { name: /^Use in evaluations: Cancel my plan/ }).click();
    await expect(page.locator('[data-testid="item-row"][data-included="false"]')).toHaveCount(1);
    const items = (await rows(`dataset_items?dataset_id=eq.${uploadId}&select=expected_answer,label,included&order=created_at`)) as { expected_answer: string | null; label: string | null; included: boolean }[];
    expect(items[1]).toMatchObject({ expected_answer: "Point to the refunds page.", label: "refunds", included: true });
    expect(items[2].included).toBe(false);
  });

  test("a new version is an editable copy; a frozen version is read-only", async ({ page }) => {
    await signInToOrg(page);
    await page.goto(`/datasets/${uploadId}`);
    await page.getByRole("button", { name: "New version" }).click();
    await expect(page).toHaveURL(/\/datasets\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { name: "upload-set v2" })).toBeVisible();
    await expect(page.getByTestId("dataset-size")).toHaveText("3 items");
    await expect(page.locator('[data-testid="item-row"][data-included="false"]')).toHaveCount(1); // exclusions are copied
    uploadV2 = page.url().split("/").pop()!;
    expect(uploadV2).not.toBe(uploadId);

    expect(await patchRow(`datasets?id=eq.${uploadId}`, { frozen: true })).toBeLessThan(300); // what the first evaluation does
    await page.goto(`/datasets/${uploadId}`);
    await expect(page.getByTestId("frozen-note")).toBeVisible();
    await expect(page.getByRole("switch").first()).toBeDisabled();
    await expect(page.getByRole("button", { name: /^Edit:/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^View:/ })).toHaveCount(3);
    await expect(page.getByRole("button", { name: /^Remove:/ })).toHaveCount(0);
    await page.goto("/datasets");
    await expect(page.locator('[data-testid="dataset-row"][data-name="upload-set"][data-version="1"]')).toContainText("Frozen");
  });

  test("Save as dataset item from Compare goes to an editable dataset only", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/playground");
    await page.getByRole("button", { name: "Compare models" }).click();
    await page.getByLabel("Instructions for the models (optional)").fill("Be brief.");
    await page.getByLabel("Your message").fill("Compare and save: say hello");
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    const cols = page.getByTestId("compare-column");
    await expect(cols).toHaveCount(2, { timeout: 60_000 });
    await cols.first().getByRole("button", { name: "Save as dataset item" }).click();
    await page.getByRole("combobox", { name: /Dataset/ }).click();
    await expect(page.getByRole("option", { name: "upload-set v2" })).toBeVisible();
    await expect(page.getByRole("option", { name: "upload-set v1" })).toHaveCount(0); // frozen: not offered
    await expect(page.getByRole("option", { name: /sample-500 v1/ })).toBeVisible();
    await page.getByRole("option", { name: "upload-set v2" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("save-item-result")).toHaveText("Saved to “upload-set” v2.");
    const items = (await rows(`dataset_items?dataset_id=eq.${uploadV2}&select=input_messages,original_answer&order=created_at.desc&limit=1`)) as { input_messages: { role: string; content: string }[]; original_answer: string }[];
    expect(items[0].input_messages).toEqual([{ role: "system", content: "Be brief." }, { role: "user", content: "Compare and save: say hello" }]);
    expect(items[0].original_answer.length).toBeGreaterThan(0);
    const [d] = (await rows(`datasets?id=eq.${uploadV2}&select=size`)) as { size: number }[];
    expect(d.size).toBe(4);
  });

  test("delete a dataset", async ({ page }) => {
    await signInToOrg(page);
    await page.goto(`/datasets/${uploadV2}`);
    await page.getByRole("button", { name: "Delete dataset" }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete dataset" }).click();
    await expect(page).toHaveURL(/\/datasets$/);
    await expect(page.locator('[data-testid="dataset-row"][data-name="upload-set"][data-version="2"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="dataset-row"][data-name="upload-set"][data-version="1"]')).toHaveCount(1); // other versions stay
    expect(await rows(`dataset_items?dataset_id=eq.${uploadV2}&select=id`)).toHaveLength(0);
  });
});
