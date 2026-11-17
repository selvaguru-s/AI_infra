import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, insertRows, PASSWORD, rows, rpc } from "./helpers";

// Module 3.9d: the evaluation wizard, live progress, the report (every number equal to the database), CSV, cancel and delete.
// Needs the dev stack: gateway, mock LLM and the evalworker (scripts/dev-up.sh).
const OWNER = "dash-owner@gateway.local";
const ORG = "Evals UI e2e";
let orgId = "", projectId = "", datasetId = "", runId = "", estimateUsd = 0;
const N = 12;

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

type Res = { item_id: string; model: string; answer: string | null; error: string | null; score: number | null; verdict: string | null; judge_error: string | null; cost_usd: number; judge_cost_usd: number; latency_ms: number | null };
const nearestRank = (v: number[], p: number) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.max(1, Math.ceil(p * s.length)) - 1] : null; };

test.describe.serial("evaluations", () => {
  test.beforeAll(async () => { await ensureUser(OWNER); await deleteOrgsNamed(ORG); });
  test.afterAll(async () => { await deleteOrgsNamed(ORG); });

  test("setup: an organization, a project and a dataset of 12 test cases", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Evals project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as { id: string }[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    datasetId = (await insertRows("datasets", { org_id: orgId, project_id: projectId, name: "ui-eval-set" }))[0].id as string;
    const items = Array.from({ length: N }, (_, i) => ({ org_id: orgId, dataset_id: datasetId, input_messages: [{ role: "user", content: `[[mock:judge]] [[mock:words=6]] question ${i}` }], original_answer: `logged answer ${i}`, expected_answer: i < 4 ? `expected ${i}` : null, included: true }));
    items.push({ org_id: orgId, dataset_id: datasetId, input_messages: [{ role: "user", content: "not used" }], original_answer: "x", expected_answer: null, included: false });
    await insertRows("dataset_items", items);
  });

  test("the wizard: choose, estimate the cost, confirm and start", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Evaluations" }).click();
    await expect(page.getByRole("heading", { name: "Evaluations", level: 1 })).toBeVisible();
    await expect(page.getByText("No evaluations yet")).toBeVisible();
    await page.getByRole("link", { name: "New evaluation" }).first().click();
    await expect(page.getByRole("heading", { name: "New evaluation", level: 1 })).toBeVisible();
    await expect(page.getByTestId("wizard-step").filter({ hasText: "Dataset" })).toHaveAttribute("data-active", "true");
    await expect(page.getByRole("combobox", { name: /Dataset/ })).toContainText("ui-eval-set v1 (13 items)");
    await page.getByRole("button", { name: "Next", exact: true }).click();

    // models: at least one is required
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Choose at least one model" })).toBeVisible();
    await page.getByRole("button", { name: /Models to compare/ }).click();
    await page.getByRole("option", { name: "gpt-5-mini", exact: true }).click();
    await page.getByRole("option", { name: "claude-haiku-5-5", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Next", exact: true }).click();

    // judge and rubric
    await expect(page.getByTestId("rubric-text")).toContainText("factually correct");
    await page.getByRole("combobox", { name: /Judging rubric/ }).click();
    await page.getByRole("option", { name: "Write my own" }).click();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Write the judging instructions" })).toBeVisible();
    await page.getByLabel("Judging instructions").fill("Judge whether the answer is short and polite.");
    await page.getByRole("button", { name: "Next", exact: true }).click();

    // cost
    await expect(page.getByTestId("estimate-total")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("estimate-row")).toHaveCount(3); // 2 models + the judge
    estimateUsd = Number(await page.getByTestId("estimate-total").getAttribute("data-usd"));
    expect(estimateUsd).toBeGreaterThan(0);
    const parts = (await page.getByTestId("estimate-row").evaluateAll((els) => els.map((e) => Number(e.getAttribute("data-usd")))));
    expect(parts.reduce((a, b) => a + b, 0)).toBeCloseTo(estimateUsd, 10);
    await expect(page.getByTestId("estimate-summary")).toContainText("12 test cases and 48 calls"); // 12 included items x 2 models x (answer + judge)
    await page.getByRole("button", { name: "Next", exact: true }).click();

    // confirm
    await expect(page.getByTestId("confirm-summary")).toContainText("gpt-5-mini, claude-haiku-5-5");
    await expect(page.getByTestId("confirm-summary")).toContainText("will be frozen");
    await page.getByLabel("Name (optional)").fill("UI eval");
    await page.getByRole("button", { name: "Start evaluation" }).click();
    await expect(page).toHaveURL(/\/evals\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    runId = page.url().split("/").pop()!;
    const [run] = (await rows(`eval_runs?id=eq.${runId}&select=name,candidates,rubric_kind,rubric_text,estimate,max_cost_usd,progress_total`)) as { name: string; candidates: string[]; rubric_kind: string; rubric_text: string; estimate: { totalUsd: number }; max_cost_usd: number; progress_total: number }[];
    expect(run).toMatchObject({ name: "UI eval", candidates: ["gpt-5-mini", "claude-haiku-5-5"], rubric_kind: "custom", rubric_text: "Judge whether the answer is short and polite.", progress_total: 24 });
    expect(run.estimate.totalUsd).toBeCloseTo(estimateUsd, 10); // what the page showed is what was stored
    expect(Number(run.max_cost_usd)).toBeGreaterThan(estimateUsd);
    const [d] = (await rows(`datasets?id=eq.${datasetId}&select=frozen`)) as { frozen: boolean }[];
    expect(d.frozen).toBe(true);
  });

  test("live progress finishes the run and every report number equals the database", async ({ page }) => {
    await signInToOrg(page);
    await page.goto(`/evals/${runId}`);
    await expect(page.getByRole("heading", { name: "UI eval", level: 1 })).toBeVisible();
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "done", { timeout: 120_000 });
    await expect(page.getByTestId("progress-text")).toHaveText("24 of 24");

    const res = (await rows(`eval_results?run_id=eq.${runId}&select=item_id,model,answer,error,score,verdict,judge_error,cost_usd,judge_cost_usd,latency_ms&limit=1000`)) as Res[];
    expect(res).toHaveLength(24);
    const db = await rpc("eval_report", { p_run: runId });
    for (const model of ["gpt-5-mini", "claude-haiku-5-5"]) {
      const mine = res.filter((r) => r.model === model);
      const scored = mine.filter((r) => r.score !== null);
      const row = page.locator(`[data-testid="report-row"][data-model="${model}"]`);
      await expect(row).toHaveAttribute("data-results", String(mine.length), { timeout: 45_000 }); // the page redraws a few seconds after the run finishes
      await expect(row).toHaveAttribute("data-answered", String(mine.filter((r) => r.answer !== null).length));
      await expect(row).toHaveAttribute("data-errors", String(mine.filter((r) => r.error !== null).length));
      await expect(row).toHaveAttribute("data-scored", String(scored.length));
      await expect(row).toHaveAttribute("data-wins", String(mine.filter((r) => r.verdict === "win").length));
      await expect(row).toHaveAttribute("data-ties", String(mine.filter((r) => r.verdict === "tie").length));
      await expect(row).toHaveAttribute("data-losses", String(mine.filter((r) => r.verdict === "loss").length));
      const avg = scored.reduce((a, r) => a + Number(r.score), 0) / scored.length;
      expect(Number(await row.getAttribute("data-avg"))).toBeCloseTo(avg, 5);
      expect(Number(await row.getAttribute("data-cost"))).toBeCloseTo(mine.reduce((a, r) => a + Number(r.cost_usd), 0), 7);
      expect(Number(await row.getAttribute("data-judge-cost"))).toBeCloseTo(mine.reduce((a, r) => a + Number(r.judge_cost_usd), 0), 7);
      const lat = mine.filter((r) => r.error === null && r.latency_ms !== null).map((r) => r.latency_ms as number);
      expect(Number(await row.getAttribute("data-p50"))).toBe(nearestRank(lat, 0.5));
      expect(Number(await row.getAttribute("data-p95"))).toBe(nearestRank(lat, 0.95));
      // ... and equal to the database function's own answer
      const f = db.find((x) => x.model === model) as Record<string, number | string>;
      expect(Number(f.results)).toBe(mine.length);
      expect(Number(f.avg_score)).toBeCloseTo(avg, 5);
      expect(Number(f.latency_p50)).toBe(Number(await row.getAttribute("data-p50")));
      expect(Number(f.latency_p95)).toBe(Number(await row.getAttribute("data-p95")));
      expect(Number(f.cost_usd)).toBeCloseTo(Number(await row.getAttribute("data-cost")), 7);
    }
    const total = res.reduce((a, r) => a + Number(r.cost_usd) + Number(r.judge_cost_usd), 0);
    expect(Number(await page.getByTestId("run-cost").getAttribute("data-usd"))).toBeCloseTo(total, 7);
    const [run] = (await rows(`eval_runs?id=eq.${runId}&select=totals,status`)) as { totals: { cost_usd: number; judge_cost_usd: number }; status: string }[];
    expect(run.totals.cost_usd + run.totals.judge_cost_usd).toBeCloseTo(total, 7);
  });

  test("the worst test cases are ranked by the lowest score and show every model's answer", async ({ page }) => {
    await signInToOrg(page);
    await page.goto(`/evals/${runId}`);
    const cards = page.getByTestId("worst-item");
    await expect(cards).toHaveCount(12); // fewer than 20 items: all of them
    const res = (await rows(`eval_results?run_id=eq.${runId}&select=item_id,score&limit=1000`)) as { item_id: string; score: number | null }[];
    const worstByItem = new Map<string, number>();
    for (const r of res) if (r.score !== null) worstByItem.set(r.item_id, Math.min(worstByItem.get(r.item_id) ?? 2, Number(r.score)));
    const expected = [...worstByItem.values()].sort((a, b) => a - b);
    const shown = await cards.evaluateAll((els) => els.map((e) => Number(e.getAttribute("data-worst"))));
    expect(shown.length).toBe(expected.length);
    shown.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 5));
    await expect(cards.first().getByTestId("worst-answer")).toHaveCount(2);
    await expect(cards.first()).toContainText("question");
    await expect(cards.first()).toContainText("Judge: mock judge");
  });

  test("the CSV has one line per result with the report columns", async ({ page }) => {
    await signInToOrg(page);
    await page.goto(`/evals/${runId}`);
    const r = await page.request.get(`/evals/${runId}/csv`);
    expect(r.status()).toBe(200);
    expect(r.headers()["content-type"]).toContain("text/csv");
    expect(r.headers()["content-disposition"]).toContain("attachment");
    const lines = (await r.text()).trim().split("\n");
    expect(lines).toHaveLength(25);
    expect(lines[0]).toBe("item_id,question,model,score,verdict,reason,answer,original_answer,expected_answer,error,judge_error,cost_usd,judge_cost_usd,latency_ms,prompt_tokens,completion_tokens,request_id");
    expect(lines.filter((l) => l.includes(",gpt-5-mini,"))).toHaveLength(12);
    expect(lines.filter((l) => l.includes(",claude-haiku-5-5,"))).toHaveLength(12);
    expect(lines[1]).toMatch(/question \d+/);
    expect(lines[1]).toContain("logged answer");
    // another visitor cannot read it
    const anon = await page.context().browser()!.newContext({ baseURL: "http://localhost:3000" });
    expect((await anon.request.get(`/evals/${runId}/csv`, { maxRedirects: 0 })).status()).not.toBe(200);
    await anon.close();
  });

  test("the list shows the finished run; a running run can be cancelled and keeps its results; a finished run can be deleted", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/evals");
    const row = page.locator(`[data-testid="run-row"][data-id="${runId}"]`);
    await expect(row).toHaveAttribute("data-status", "done");
    await expect(row.getByTestId("progress-text")).toHaveText("24 of 24");

    // a second, slow run (queued directly, as the wizard would)
    const slow = (await insertRows("datasets", { org_id: orgId, project_id: projectId, name: "ui-slow-set" }))[0].id as string;
    await insertRows("dataset_items", Array.from({ length: 20 }, (_, i) => ({ org_id: orgId, dataset_id: slow, input_messages: [{ role: "user", content: `[[mock:slow=600ms]] [[mock:judge]] slow question ${i}` }], original_answer: "x" })));
    const rid = (await insertRows("eval_runs", { org_id: orgId, project_id: projectId, dataset_id: slow, name: "Slow run", candidates: ["gpt-5-mini"], judge_model: "gpt-5-mini", rubric_kind: "correctness", rubric_text: "Judge whether the answer is correct.", max_cost_usd: 1 }))[0].id as string;
    await page.goto(`/evals/${rid}`);
    await expect(page.getByRole("button", { name: "Cancel run" })).toBeVisible();
    await expect.poll(async () => ((await rows(`eval_results?run_id=eq.${rid}&select=id`)) as unknown[]).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
    await page.getByRole("button", { name: "Cancel run" }).click();
    await expect(page.getByText(/Stopping after the current item/)).toBeVisible();
    await expect(page.getByTestId("run-status")).toHaveAttribute("data-status", "cancelled", { timeout: 60_000 });
    const kept = (await rows(`eval_results?run_id=eq.${rid}&select=id`)) as unknown[];
    expect(kept.length).toBeGreaterThanOrEqual(2);
    expect(kept.length).toBeLessThan(20);
    await expect(page.getByTestId("report-row")).toHaveAttribute("data-results", String(kept.length));
    await expect(page.getByRole("button", { name: "Cancel run" })).toHaveCount(0);

    // delete the finished run
    await page.getByRole("button", { name: "Delete run" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete run" }).click();
    await expect(page).toHaveURL(/\/evals$/);
    await expect(page.locator(`[data-testid="run-row"][data-id="${rid}"]`)).toHaveCount(0);
    expect(await rows(`eval_results?run_id=eq.${rid}&select=id`)).toHaveLength(0);
  });

  test("a custom rubric can be saved for reuse and then chosen", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/evals/new");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: /Models to compare/ }).click();
    await page.getByRole("option", { name: "gpt-5-mini", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("combobox", { name: /Judging rubric/ }).click();
    await page.getByRole("option", { name: "Write my own" }).click();
    await page.getByLabel("Judging instructions").fill("Judge whether the tone is friendly and the answer is complete.");
    await page.getByLabel("Save for reuse as (optional)").fill("friendly-tone");
    await page.getByRole("button", { name: "Save rubric" }).click();
    await expect(page.getByText(/Rubric saved/)).toBeVisible();
    expect(await rows(`eval_rubrics?org_id=eq.${orgId}&name=eq.friendly-tone&select=instructions`)).toHaveLength(1);
    await page.goto("/evals/new");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: /Models to compare/ }).click();
    await page.getByRole("option", { name: "gpt-5-mini", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("combobox", { name: /Judging rubric/ }).click();
    await page.getByRole("option", { name: "Saved: friendly-tone" }).click();
    await expect(page.getByTestId("rubric-text")).toContainText("tone is friendly");
  });
});
