import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteRows, ensureUser, insertRows, PASSWORD, rows, rpc } from "./helpers";

// Phase 5 F6: rewrite weak answers with a teacher model while building a training dataset. Needs the dev stack (builderworker, gateway and the mock model run in it).
// Works on its OWN project ("pw-relabel"). The platform operator allows the teacher through the real database function.
const OWNER = "dash-owner@gateway.local";
const OPERATOR = "pw-relabel-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY!;
const TEACHER = "gpt-5-mini";
const MODEL = "f6-pw-model";
let org = "", project = "", ownerId = "", opId = "", startBalance = 0;

const rid = (i: number) => `req_${(i + 1).toString(16).padStart(24, "0")}`;
async function operatorRpc(fn: string, body: unknown) {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: OPERATOR, password: PASSWORD }) });
  const token = (await t.json()).access_token as string;
  const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${await r.text()}`);
  return r.json();
}
const balance = async () => Number(((await rows(`org_balances?org_id=eq.${org}&select=balance_micro`))[0] as { balance_micro: number } | undefined)?.balance_micro ?? 0);
async function setBalance(micro: number) {
  const diff = micro - (await balance());
  if (diff) await rpc("billing_apply", { p_org: org, p_kind: "adjustment", p_amount: diff, p_idem: `pw-relabel-${Date.now()}-${Math.random()}`, p_ref: "relabel e2e", p_meta: {} });
}

// 8 samples: 5 good (score 0.9), 1 with a thumbs-down (score 0.9), 2 with a low score (0.2): with a minimum score of 0.5, 3 are weak
async function seed() {
  const samples: string[] = [], scores: string[] = [];
  for (let i = 0; i < 8; i++) {
    const ts = new Date(Date.now() - (i + 1) * 60_000).toISOString().replace("T", " ").replace("Z", "").slice(0, 23);
    samples.push(JSON.stringify({ request_id: rid(i), created_at: ts, org_id: org, project_id: project, api: "chat", stream: false, model: MODEL, provider: "azure-openai", use_case: "support",
      prompt_tokens: 20, completion_tokens: 10, messages: JSON.stringify([{ role: "user", content: `question ${i} ${"word".repeat(i + 2)} ${i * 41} about topic ${i * 13}` }]), answer: `original answer ${i}`, mask_counts: {} }));
    scores.push(JSON.stringify({ monitor_id: "00000000-0000-0000-0000-0000000000f7", org_id: org, project_id: project, request_id: rid(i), created_at: ts, model: MODEL, score: i >= 6 ? 0.2 : 0.9, judge_model: "mock-judge" }));
  }
  await chExec("INSERT INTO gateway.training_samples FORMAT JSONEachRow", samples.join("\n"));
  await chExec("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, score, judge_model) FORMAT JSONEachRow", scores.join("\n"));
  await insertRows("feedback", { org_id: org, project_id: project, request_id: rid(5), rating: -1, score: 0, source: "dashboard", user_id: ownerId, creator: `user:${ownerId}` });
}
async function wipe() {
  for (const t of ["training_samples", "quality_scores", "requests", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`).catch(() => {});
  await deleteRows(`dataset_builds?project_id=eq.${project}`);
  await deleteRows(`datasets?project_id=eq.${project}`);
  await deleteRows(`feedback?project_id=eq.${project}`);
}

test.beforeAll(async () => {
  test.skip(!(await chUp()), "ClickHouse is not running");
  ownerId = await ensureUser(OWNER);
  opId = await ensureUser(OPERATOR);
  org = ((await rows(`org_members?user_id=eq.${ownerId}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-relabel&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-relabel" }))[0].id as string);
  await wipe();
  await deleteRows(`platform_admins?user_id=eq.${opId}`);
  await insertRows("platform_admins", { user_id: opId });
  startBalance = await balance();
  await setBalance(startBalance + 5_000_000);
  await seed();
});
test.afterAll(async () => {
  if (opId) { await operatorRpc("platform_set_teacher_model", { p_model: TEACHER, p_enabled: false }).catch(() => {}); await deleteRows(`platform_admins?user_id=eq.${opId}`); }
  if (project) await wipe();
  if (org) await setBalance(startBalance);
});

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
const openDialog = async (page: Page) => {
  await page.getByRole("button", { name: "Build training dataset" }).click();
  const dlg = page.getByRole("dialog", { name: "Build a training dataset" });
  await expect(dlg).toBeVisible();
  return dlg;
};

test.describe.serial("rewrite weak answers with a stronger model", () => {
  test("until the platform approves a teacher, the option is not offered", async ({ page }) => {
    await open(page);
    const dlg = await openDialog(page);
    await expect(dlg.getByTestId("relabel-unavailable")).toContainText("not available yet");
    await expect(dlg.getByTestId("relabel-section")).toHaveCount(0);
    await settled(dlg);
    expect(await axeSerious(page)).toEqual([]);
  });

  test("the platform operator approves a teacher", async () => {
    await operatorRpc("platform_set_teacher_model", { p_model: TEACHER, p_enabled: true, p_terms_checked: true });
    expect(await rows(`teacher_models?model=eq.${TEACHER}&select=enabled`)).toEqual([{ enabled: true }]);
  });

  for (const [theme, width] of [["light", 1280], ["dark", 1280], ["light", 390]] as const) {
    test(`the estimate is needed before anything starts and goes stale when a setting changes; axe: ${theme} at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, theme);
      const dlg = await openDialog(page);
      const sw = dlg.getByRole("switch", { name: "Rewrite weak answers with a stronger model" });
      await expect(sw).toHaveAttribute("aria-checked", "false");
      await sw.click();
      await expect(dlg.getByText("Rewrite weak answers with a stronger model: On")).toBeVisible();
      await expect(dlg.getByRole("combobox", { name: "Teacher model" })).toContainText(TEACHER);
      await dlg.getByRole("button", { name: "Confirm and start build" }).click();
      await expect(dlg.getByRole("alert")).toContainText("The most you will spend");              // a mistake is explained inside the dialog
      await dlg.getByLabel("The most you will spend, in dollars").fill("1");
      await dlg.getByRole("button", { name: "Confirm and start build" }).click();
      await expect(dlg.getByRole("alert")).toContainText("Estimate the cost first");
      await expect(dlg.getByTestId("relabel-estimate")).toContainText("Nothing is sent or charged until you confirm");
      await dlg.getByLabel(/Quality score at least/).fill("0.5");
      await dlg.getByRole("button", { name: "Estimate cost" }).click();
      const est = dlg.getByTestId("relabel-estimate");
      await expect(est).toContainText("Up to 3 weak answers would be rewritten with gpt-5-mini");
      await expect(est).toContainText("The job stops by itself at your cap of $1.00");
      await expect(est).toContainText("By pressing Confirm and start build you agree");
      await settled(dlg);
      expect(await axeSerious(page)).toEqual([]);
      // changing a setting makes the estimate stale: it has to be made again
      await dlg.getByLabel(/Quality score at least/).fill("0.1");
      await expect(est).toContainText("Press Estimate cost");
      await dlg.getByRole("button", { name: "Confirm and start build" }).click();
      await expect(dlg.getByRole("alert")).toContainText("Estimate the cost first");
      await expect(page.getByTestId("build-row")).toHaveCount(0);
    });
  }

  test("the build rewrites the weak answers, charges the credit, and the report and dataset page say so", async ({ page }) => {
    await open(page);
    const dlg = await openDialog(page);
    await dlg.getByLabel("Dataset name").fill("pw-rewritten");
    await dlg.getByLabel(/Quality score at least/).fill("0.5");
    await dlg.getByRole("switch", { name: "Rewrite weak answers with a stronger model" }).click();
    await dlg.getByLabel("The most you will spend, in dollars").fill("1");
    await dlg.getByRole("button", { name: "Estimate cost" }).click();
    await expect(dlg.getByTestId("relabel-estimate")).toContainText("Up to 3 weak answers");
    await dlg.getByRole("button", { name: "Confirm and start build" }).click();
    await expect(dlg).toBeHidden();
    const row = page.getByTestId("build-row").first();
    await expect(row).toContainText("pw-rewritten");
    await expect(row.locator("[data-status=done]")).toBeVisible({ timeout: 90_000 });
    await expect(row).toContainText("8 examples kept of 8");   // nothing was dropped: the 3 weak answers were rewritten instead
    const params = (await rows(`dataset_builds?project_id=eq.${project}&name=eq.pw-rewritten&select=params`))[0] as { params: { relabel: { model: string; max_cost_usd: number; estimate_usd: number } } };
    expect(params.params.relabel).toMatchObject({ model: TEACHER, max_cost_usd: 1 });
    expect(params.params.relabel.estimate_usd).toBeGreaterThan(0);
    await row.getByRole("link", { name: "Open dataset and report" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("pw-rewritten v1");
    const rep = page.getByTestId("relabel-report");
    await expect(rep).toContainText("3 of 3 weak answers were rewritten with gpt-5-mini");
    await expect(rep).toContainText("you set a cap of $1.00");
    await expect(page.getByTestId("health-report")).toContainText("8 samples looked at, 8 kept");
    await expect(page.getByTestId("rewritten-by")).toHaveCount(3);
    await expect(page.getByTestId("rewritten-by").first()).toHaveText("Rewritten by gpt-5-mini");
    const items = (await rows(`dataset_items?dataset_id=eq.${(await rows(`datasets?project_id=eq.${project}&name=eq.pw-rewritten&select=id`))[0].id}&relabelled_by=eq.${TEACHER}&select=original_answer,expected_answer`)) as { original_answer: string; expected_answer: string }[];
    expect(items).toHaveLength(3);
    for (const it of items) { expect(it.original_answer).toMatch(/^original answer [567]$/); expect(it.expected_answer).toMatch(/^Mock reply to:/); }
    expect(await axeSerious(page)).toEqual([]);
  });

  test("a cap that is too small leaves the rest out, and the report says so", async ({ page }) => {
    await open(page);
    const dlg = await openDialog(page);
    await dlg.getByLabel("Dataset name").fill("pw-capped");
    await dlg.getByLabel(/Quality score at least/).fill("0.5");
    await dlg.getByRole("switch", { name: "Rewrite weak answers with a stronger model" }).click();
    await dlg.getByLabel("The most you will spend, in dollars").fill("0.000001");
    await dlg.getByRole("button", { name: "Estimate cost" }).click();
    await expect(dlg.getByTestId("relabel-estimate")).toContainText("Your cap of $0.000");   // below the estimate: the dialog says what happens
    await expect(dlg.getByTestId("relabel-estimate")).toContainText("stops when it is reached");
    await dlg.getByRole("button", { name: "Confirm and start build" }).click();
    const row = page.getByTestId("build-row").first();
    await expect(row.locator("[data-status=done]")).toBeVisible({ timeout: 90_000 });
    await expect(row).toContainText("6 examples kept of 8");   // 5 good + 1 rewritten; 2 left out
    await row.getByRole("link", { name: "Open dataset and report" }).click();
    await expect(page.getByTestId("relabel-report")).toContainText("1 of 3 weak answers were rewritten");
    await expect(page.getByTestId("relabel-report")).toContainText("The cap was reached, so 2 were left out");
    await expect(page.getByTestId("health-report")).toContainText("2 weak answers were not rewritten because the budget ran out");
  });
});
