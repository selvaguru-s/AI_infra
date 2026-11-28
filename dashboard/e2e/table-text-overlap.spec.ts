import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Long prompts and answers must wrap inside their own column on the Training data table and the dataset items table. They used to run across
// the neighbouring columns (the shared table cell is whitespace-nowrap, so max-w-* alone does not wrap anything). Own project "pw-table-text".
const OWNER = "dash-owner@gateway.local";
const LONG = "To reset your password open the company portal, choose Account, then Reset password, and follow the steps sent to your registered phone. If the portal says your account is locked wait fifteen minutes or call the help desk on extension 4417 and have your employee number ready.";
const ASK = (i: number) => `I forgot my password and the portal says my account is locked after too many attempts. What do I do now? (${i})`;
let org = "";
let project = "";
let datasetId = "";

test.beforeAll(async () => {
  test.skip(!(await chUp()), "ClickHouse is not running");
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const ex = (await rows(`projects?org_id=eq.${org}&name=eq.pw-table-text&select=id`)) as { id: string }[];
  project = ex[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-table-text" }))[0].id as string);
  await deleteRows(`datasets?project_id=eq.${project}`);
  await chExec(`ALTER TABLE gateway.training_samples DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`);
  const created = new Date(Date.now() - 3600_000).toISOString().replace("T", " ").replace("Z", "").slice(0, 23);
  await chExec("INSERT INTO gateway.training_samples FORMAT JSONEachRow", [0, 1].map((i) => JSON.stringify({
    request_id: `req_${String(i + 5).repeat(24)}`, created_at: created, org_id: org, project_id: project, api: "chat", stream: false, model: "gpt-6-sol", provider: "azure",
    use_case: "", prompt_tokens: 60, completion_tokens: 90, messages: JSON.stringify([{ role: "system", content: "You are the IT help desk assistant." }, { role: "user", content: ASK(i) }]),
    answer: LONG, mask_counts: {} })).join("\n"));
  const ds = (await insertRows("datasets", { org_id: org, project_id: project, name: "table-text", purpose: "training",
    report: { read: 2, kept: 2, train: 2, held_out: 0, removed: {}, tokens: { p50: 100, p95: 120, total: 200 }, use_cases: {}, models: { "gpt-6-sol": 2 }, avg_score: null, scored: 0, warnings: [] } }))[0];
  datasetId = ds.id as string;
  await insertRows("dataset_items", [0, 1].map((i) => ({ org_id: org, dataset_id: datasetId, input_messages: [{ role: "user", content: ASK(i) }], original_answer: LONG, expected_answer: LONG, label: "support" })));
});
test.afterAll(async () => {
  if (!project) return;
  await deleteRows(`eval_runs?project_id=eq.${project}`);   // a dataset with runs cannot be deleted
  await deleteRows(`datasets?project_id=eq.${project}`);
  if (await chUp()) await chExec(`ALTER TABLE gateway.training_samples DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`).catch(() => {});
});

async function open(page: Page, path: string) {
  await page.context().addCookies([{ name: "gw_project", value: project, url: "http://localhost:3000" }, { name: "gw_org", value: org, url: "http://localhost:3000" }]);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.goto(path);
}

/** Cells whose text reaches past their own box (the text would draw over the next column). */
const overflowing = (page: Page) => page.evaluate(() => {
  const bad: string[] = [];
  document.querySelectorAll("table tbody tr").forEach((tr, r) => tr.querySelectorAll("td").forEach((td, c) => {
    const range = document.createRange();
    range.selectNodeContents(td);
    const content = range.getBoundingClientRect();
    const box = td.getBoundingClientRect();
    if (content.width > 0 && content.right > box.right + 1) bad.push(`row ${r} cell ${c}: text ends at ${Math.round(content.right)}px, the cell at ${Math.round(box.right)}px`);
  }));
  return bad;
});

for (const width of [1280, 390]) {
  test(`evaluation runs: a long list of models wraps in its column at ${width} px`, async ({ page }) => {
    await deleteRows(`eval_runs?project_id=eq.${project}`);
    await insertRows("eval_runs", { org_id: org, project_id: project, dataset_id: datasetId, name: "Long model names", status: "done", progress_total: 12, progress_done: 12,
      candidates: ["gpt-5.5-codex-max-preview-2026-11", "claude-sonnet-4-5-20250929-thinking", "deepseek-v3.2-speciale-fireworks", "mistral-large-instruct-latest"],
      judge_model: "gpt-5-mini", rubric_kind: "correctness", rubric_text: "Judge whether the answer is correct and complete." });
    await page.setViewportSize({ width, height: 900 });
    await open(page, "/evals");
    await expect(page.getByTestId("run-row").first()).toBeVisible();
    expect(await overflowing(page)).toEqual([]);
  });

  test(`training samples: long text wraps in its column at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, "/training");
    await expect(page.getByText("2 samples in this view")).toBeVisible();
    expect(await overflowing(page)).toEqual([]);
    const prompt = page.locator("table tbody tr").first().locator("td").nth(1);
    expect((await prompt.boundingBox())!.width).toBeLessThanOrEqual(330); // a column, not a line as long as the text
  });

  test(`dataset items: long text wraps in its column at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, `/datasets/${datasetId}`);
    await expect(page.getByTestId("item-row").first()).toBeVisible();
    expect(await overflowing(page)).toEqual([]);
    const answer = page.getByTestId("item-row").first().locator("td").nth(2);
    expect((await answer.boundingBox())!.width).toBeLessThanOrEqual(330);
  });
}
