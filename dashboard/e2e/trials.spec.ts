import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, insertRows, patchRow, PASSWORD, rows } from "./helpers";

// Module 3.14b-2: weekly suggestions (new badge, dismiss, mark as seen), "Try on 10% of traffic", and the Apply / Discard of a trial. The traffic,
// the scores and the judge scores are seeded with known values, so every figure expected here is computed from them.
const OWNER = "dash-owner@gateway.local";
const ORG = "Trials UI e2e";
let orgId = "", projectId = "";
const HOUR = 3_600_000;
const now = Date.now();
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const STRONG = "gpt-5", CHEAP = "gpt-5-nano";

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

const suggestion = async () => (await rows(`model_suggestions?org_id=eq.${orgId}&option_model=eq.${CHEAP}&select=status`))[0] as { status: string } | undefined;
const trialRows = async () => (await rows(`canary_trials?org_id=eq.${orgId}&select=*&order=started_at`)) as Record<string, unknown>[];

/** Judge scores for a trial's two monitors: the candidate's average and the current model's average. */
async function seedScores(canaryMonitor: string, baselineMonitor: string, canaryAvg: number, baselineAvg: number, tag: string) {
  const mk = (monitor: string, model: string, avg: number, n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({
    monitor_id: monitor, org_id: orgId, project_id: projectId, request_id: `req_sc_${tag}_${model}_${i}`, created_at: fmt(new Date(now - (i + 1) * HOUR)), scored_at: fmt(new Date(now - i * 1000)),
    model, score: avg + (i % 2 ? 0.01 : -0.01), judge_model: "gpt-5-mini", judge_cost_usd: "0.00010000" }));
  await chExec("INSERT INTO gateway.quality_scores SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [...mk(canaryMonitor, CHEAP, canaryAvg, 40), ...mk(baselineMonitor, STRONG, baselineAvg, 60)].join("\n"));
}

test.describe.serial("trials and weekly suggestions", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) {
      for (const t of ["requests", "request_bodies", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
      await chExec(`ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
    }
  });

  test("setup: an organization, traffic, scores and one weekly suggestion", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Trials project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as unknown[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({
      request_id: `req_tr${i.toString().padStart(4, "0")}`, created_at: fmt(new Date(now - (2 + (i % 40)) * HOUR)), org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000cafe",
      key_prefix: "gw_live_tr01", api: "chat", model_requested: STRONG, model: STRONG, provider: "openai", credential_source: "platform", status: 200, prompt_tokens: 2000, completion_tokens: 200,
      cost_usd: "0.10000000", latency_ms: 100, attempts: 1, cache: "miss", tags: {}, source: "app", use_case: "classification" }));
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", lines.join("\n"));
    const score = (model: string, q: number, n: number) => ({ org_id: orgId, model, task: "classification", quality: q, tenant_quality: q, samples: n, sources: { evals: n } });
    await insertRows("model_task_scores", [score(STRONG, 0.94, 60), score(CHEAP, 0.93, 40)]);
    // what the weekly job would have stored (the job itself is covered by suggestions_e2e.py)
    await insertRows("model_suggestions", { org_id: orgId, project_id: projectId, use_case: "classification", model: STRONG, requested: STRONG, option_model: CHEAP, kind: "cheaper", savings_usd: 9.6, savings_pct: 0.96, quality: 0.93, current_quality: 0.94, measured: true });
  });

  test("a new weekly suggestion is flagged; it can be marked as seen, and dismissed", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/advisor");
    await expect(page.getByRole("heading", { name: "Recommendations", level: 1 })).toBeVisible();
    await expect(page.getByTestId("advisor-new")).toHaveAttribute("data-count", "1");
    const opt = page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]');
    await expect(opt.getByTestId("advisor-option-new")).toBeVisible();
    await page.getByRole("button", { name: "Mark all as seen" }).click();
    await expect(page.getByTestId("advisor-new")).toHaveCount(0);
    expect((await suggestion())?.status).toBe("seen");
    await expect(opt.getByTestId("advisor-option-new")).toHaveCount(0);
    await opt.getByRole("button", { name: "Dismiss" }).click();
    await expect.poll(async () => (await suggestion())?.status).toBe("dismissed");
    await expect(opt.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
    await patchRow(`model_suggestions?org_id=eq.${orgId}`, { status: "new" }); // back to new for the trial tests
  });

  test("Try on 10% creates the rule, two monitors and the trial; only one trial per model name", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/advisor");
    const opt = page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]');
    await opt.getByRole("button", { name: "Try on 10% of traffic" }).click();
    const dlg = page.getByRole("dialog");
    await expect(dlg).toContainText("10% of the requests for gpt-5 will run on gpt-5-nano");
    await dlg.getByRole("button", { name: "Start trial" }).click();
    await expect(page.getByText("Trial started")).toBeVisible();
    const [t] = await trialRows();
    expect(t).toMatchObject({ requested: STRONG, current_model: STRONG, candidate: CHEAP, split_pct: 10, status: "running", ended_at: null });
    const rule = (await rows(`model_rules?id=eq.${t.rule_id}&select=*`))[0];
    expect(rule).toMatchObject({ scope: "project", scope_id: projectId, pattern: STRONG, action: "model", target: CHEAP, split_pct: 10, enabled: true });
    const mons = (await rows(`quality_monitors?org_id=eq.${orgId}&select=id,model,tag,sample_rate,enabled&order=name`)) as { id: string; model: string | null; tag: string | null; sample_rate: number; enabled: boolean }[];
    const canary = mons.find((m) => m.id === t.canary_monitor_id)!, baseline = mons.find((m) => m.id === t.baseline_monitor_id)!;
    expect(canary).toMatchObject({ tag: `canary_rule=${String(t.rule_id).slice(0, 8)}`, model: null, enabled: true });
    expect(baseline).toMatchObject({ model: STRONG, tag: null, enabled: true });
    expect(Number(canary.sample_rate)).toBeCloseTo(0.5, 6);
    expect(Number(baseline.sample_rate)).toBeCloseTo(0.05, 6);
    expect((await suggestion())?.status).toBe("seen");
    // the page: one running trial, collecting; no second trial for the same name
    const trial = page.getByTestId("trial");
    await expect(trial).toHaveCount(1);
    await expect(trial).toHaveAttribute("data-state", "collecting");
    await expect(trial).toHaveAttribute("data-status", "running");
    await expect(page.getByTestId("trial-verdict")).toContainText("Still collecting: 7 more days, 30 more judged answers from the new model, 30 more judged answers from the current model");
    await expect(opt.getByRole("button", { name: "Try on 10% of traffic" })).toHaveCount(0);
    await expect(opt).toContainText("A trial for gpt-5 is running");
    // the Model rules page shows the share
    await page.goto("/rules");
    await expect(page.locator('[data-testid="rule-row"][data-pattern="gpt-5"]').getByTestId("rule-split")).toContainText("10% of requests");
  });

  test("a week later the scores decide the verdict; discarding removes the rule and pauses the monitors", async ({ page }) => {
    const [t] = await trialRows();
    await patchRow(`canary_trials?id=eq.${t.id}`, { started_at: new Date(now - 8 * 86_400_000).toISOString() }); // 8 days ago (the guard allows no change to started_at for users, the service key may)
    await seedScores(String(t.canary_monitor_id), String(t.baseline_monitor_id), 0.9, 0.94, "a"); // candidate 0.04 lower
    await signInToOrg(page);
    await page.goto("/advisor");
    const trial = page.getByTestId("trial");
    await expect(trial).toHaveAttribute("data-state", "worse");
    await expect(trial).toHaveAttribute("data-canary-n", "40");
    await expect(trial).toHaveAttribute("data-baseline-n", "60");
    await expect(page.getByTestId("trial-scores")).toContainText("New model 0.90 (40 judged)");
    await expect(page.getByTestId("trial-scores")).toContainText("gpt-5 0.94 (60 judged)");
    await expect(page.getByTestId("trial-verdict")).toHaveText("The new model scored 0.90 against 0.94: 0.04 lower, more than the 0.02 you accept.");
    await trial.getByRole("button", { name: "Discard" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Discard" }).click();
    await expect.poll(async () => (await trialRows())[0].status).toBe("discarded");
    expect((await trialRows())[0].ended_at).not.toBeNull();
    await expect.poll(async () => (await rows(`model_rules?id=eq.${t.rule_id}&select=id`)).length).toBe(0);
    await expect.poll(async () => ((await rows(`quality_monitors?org_id=eq.${orgId}&select=enabled`)) as { enabled: boolean }[]).every((m) => !m.enabled)).toBe(true);
    await expect(page.getByTestId("trial")).toHaveAttribute("data-status", "discarded");
    await expect(page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("button", { name: "Try on 10% of traffic" })).toBeVisible(); // can try again
  });

  test("a second trial with good scores is applied: the rule becomes a normal one", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/advisor");
    await page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("button", { name: "Try on 10% of traffic" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Start trial" }).click();
    await expect(page.getByTestId("trial")).toHaveCount(2);
    const t = (await trialRows()).find((r) => r.status === "running")!;
    await patchRow(`canary_trials?id=eq.${t.id}`, { started_at: new Date(now - 9 * 86_400_000).toISOString() });
    await seedScores(String(t.canary_monitor_id), String(t.baseline_monitor_id), 0.93, 0.94, "b"); // 0.01 lower: within the tolerance
    await page.goto("/advisor");
    const running = page.locator('[data-testid="trial"][data-status="running"]');
    await expect(running).toHaveAttribute("data-state", "good");
    await expect(running.getByTestId("trial-verdict")).toHaveText("The new model scored 0.93 against 0.94: 0.01 lower, within the 0.02 you accept.");
    await running.getByRole("button", { name: "Apply to all requests" }).click();
    await expect(page.getByRole("dialog")).toContainText("every request for gpt-5 will run on gpt-5-nano");
    await page.getByRole("dialog").getByRole("button", { name: "Apply", exact: true }).click();
    await expect.poll(async () => (await trialRows()).find((r) => r.id === t.id)?.status).toBe("applied");
    // the trial row is closed first; the rule, the monitors and the suggestion follow a moment later
    await expect.poll(async () => (await rows(`model_rules?id=eq.${t.rule_id}&select=split_pct,target,enabled`))[0]).toMatchObject({ split_pct: 100, target: CHEAP, enabled: true });
    await expect.poll(async () => (await suggestion())?.status).toBe("applied");
    await page.goto("/rules");
    await expect(page.locator('[data-testid="rule-row"][data-pattern="gpt-5"]').getByTestId("rule-split")).toHaveCount(0); // a normal rule now
  });

  test("the page with trials and its dialogs are accessible and fit a phone, in light and dark", async ({ page }) => {
    test.setTimeout(180_000);
    await signInToOrg(page);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => localStorage.setItem("gw-theme", t), theme);
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto("/advisor");
      await expect(page.getByTestId("trial").first()).toBeVisible();
      await page.waitForTimeout(600);
      const scan = async (what: string) => {
        const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
        expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${what} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")} ${(v.nodes[0]?.html ?? "").slice(0, 160)}`)).toEqual([]);
      };
      await scan("recommendations with trials");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.setViewportSize({ width: 1280, height: 800 });
    }
  });
});
