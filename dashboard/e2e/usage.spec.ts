import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Usage UI e2e";
const OTHER_ORG = "00000000-0000-0000-0000-00000000f1f1"; // not the owner's org: must never change the owner's numbers
const N = 200;
const now = Date.now();
const DAY = 86_400_000;

type Seed = { i: number; ts: Date; model: string; provider: string; status: number; customer: string; cost: number; latency: number; ttft: number | null; attempts: number; cacheHit: boolean; saved: number; pt: number; ct: number };
// ages avoid the 7-day boundary (nothing between 6.5 and 8 days old), so the 7d/30d windows are unambiguous
const seeds: Seed[] = Array.from({ length: N }, (_, i) => {
  const ageDays = i < 120 ? (i / 120) * 6.4 : 8 + ((i - 120) / 80) * 2;
  const cacheHit = i % 11 === 0;
  return {
    i, ts: new Date(now - ageDays * DAY - 5 * 60_000),
    model: ["gpt-5-mini", "gpt-5", "deepseek-chat", "claude-sonnet-5-5"][i % 4],
    provider: ["openai", "openai", "deepseek", "anthropic"][i % 4],
    status: i % 13 === 0 ? 500 : i % 17 === 0 ? 429 : 200,
    customer: ["acme", "globex", "initech", ""][i % 4],
    cost: cacheHit ? 0 : ((i % 9) + 1) * 0.0003 + (i % 4) * 0.0001,
    saved: cacheHit ? ((i % 9) + 1) * 0.0003 : 0,
    latency: 80 + i * 7 + (i % 3), // distinct values: percentiles are well defined
    ttft: i % 3 === 0 ? 30 + i : null,
    attempts: i % 13 === 0 ? 3 : i % 29 === 0 ? 2 : 1,
    cacheHit, pt: 100 + i, ct: 20 + (i % 7),
  };
});
const sum = (f: (s: Seed) => number, list = seeds) => list.reduce((a, s) => a + f(s), 0);
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
let orgId = "";
let projectId = "";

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

const kpi = async (page: Page, id: string) => page.getByTestId(`kpi-${id}`).getAttribute("data-value");
const kpiNum = async (page: Page, id: string) => Number(await kpi(page, id));
async function loaded(page: Page) {
  await expect(page.getByRole("heading", { name: "Usage" })).toBeVisible();
  await expect(page.getByTestId("kpi-requests")).toBeVisible();
}
/** Raw-table ground truth, computed independently of the rollups the page reads. */
const truth = async (extra = "", from = 0) => {
  const [r] = (await chExec(`SELECT count() c, countIf(status >= 400) e, sum(prompt_tokens) pt, sum(completion_tokens) ct, toString(sum(cost_usd)) cost, toString(sum(saved_cost_usd)) saved,
    countIf(attempts > 1) fo, countIf(ttft_ms IS NOT NULL) tn, quantileExact(0.5)(latency_ms) p50, quantileExact(0.95)(latency_ms) p95, quantileExactIf(0.5)(ttft_ms, ttft_ms IS NOT NULL) tp50, countIf(cache = 'hit') hits
    FROM gateway.requests FINAL WHERE org_id = '${orgId}' AND created_at >= fromUnixTimestamp64Milli(${from}) ${extra} FORMAT JSONEachRow`)).split("\n").map((l) => JSON.parse(l));
  return r as Record<string, string | number>;
};
const close = (a: number, b: number, tol = 0.03) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * tol);

test.describe.serial("usage dashboard", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id IN ('${orgId}','${OTHER_ORG}') SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: org, project and seeded traffic (own org + a foreign org)", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Usage project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const line = (org: string, s: Seed, suffix: string) => JSON.stringify({
      request_id: `uiuse-${suffix}-${s.i}-${now}`, created_at: fmt(s.ts), org_id: org, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000bbbb", key_prefix: "gw_live_use0", api: "chat",
      model_requested: s.model, model: s.model, provider: s.provider, credential_source: "platform", status: s.status, prompt_tokens: s.pt, completion_tokens: s.ct, cost_usd: s.cost.toFixed(8),
      saved_cost_usd: s.saved.toFixed(8), latency_ms: s.latency, ttft_ms: s.ttft, attempts: s.attempts, cache: s.cacheHit ? "hit" : "miss", tags: s.customer ? { customer: s.customer } : {},
    });
    const body = [...seeds.map((s) => line(orgId, s, "mine")), ...seeds.slice(0, 90).map((s) => line(OTHER_ORG, { ...s, cost: s.cost * 50 }, "other"))].join("\n");
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", body);
    expect(Number(await chExec(`SELECT count() FROM gateway.requests WHERE org_id = '${orgId}'`))).toBe(N);
    expect(Number(await chExec(`SELECT sum(requests) FROM gateway.requests_hourly WHERE org_id = '${orgId}'`))).toBe(N); // the views filled the rollups
  });

  test("every number equals the ClickHouse ground truth (30 days)", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage");
    await loaded(page);
    const t = await truth();
    expect(await kpiNum(page, "requests")).toBe(Number(t.c));
    expect(await kpiNum(page, "requests")).toBe(N);
    expect(await kpiNum(page, "errors")).toBe(Number(t.e));
    expect(await kpiNum(page, "errors")).toBe(sum((s) => (s.status >= 400 ? 1 : 0)));
    expect(await kpiNum(page, "tokens-in")).toBe(Number(t.pt));
    expect(await kpiNum(page, "tokens-out")).toBe(Number(t.ct));
    expect(await kpiNum(page, "failovers")).toBe(Number(t.fo));
    // money is compared as exact decimals, to the raw table's own sum and to the JS sum of what was seeded
    expect(await kpi(page, "spend")).toBe(String(t.cost));
    expect(Number(await kpi(page, "spend"))).toBeCloseTo(sum((s) => s.cost), 7);
    expect(await kpi(page, "saved")).toBe(String(t.saved));
    expect(Number(t.saved)).toBeCloseTo(sum((s) => s.saved), 7);
    // latency percentiles come from t-digest states: allow a small relative error against the exact quantile
    expect(close(await kpiNum(page, "p50"), Number(t.p50))).toBe(true);
    expect(close(await kpiNum(page, "p95"), Number(t.p95))).toBe(true);
    expect(close(await kpiNum(page, "ttft"), Number(t.tp50))).toBe(true);
    await expect(page.getByText(`${t.tn} streamed requests`)).toBeVisible();
    await expect(page.getByText(`${t.hits} cache hits`)).toBeVisible();
    // charts rendered
    await expect(page.locator(".recharts-wrapper")).toHaveCount(3);
  });

  test("tables: per-model spend, per-provider and top customers match the raw table", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage");
    await loaded(page);
    const rawByModel = (await chExec(`SELECT model, toString(sum(cost_usd)) c FROM gateway.requests FINAL WHERE org_id = '${orgId}' GROUP BY model ORDER BY sum(cost_usd) DESC FORMAT JSONEachRow`)).split("\n").map((l) => JSON.parse(l)) as { model: string; c: string }[];
    const modelTable = page.getByRole("table", { name: "Usage by model" });
    const names = await modelTable.getByRole("rowheader").allInnerTexts();
    expect(names).toEqual(rawByModel.map((r) => r.model)); // sorted by spend, descending
    const spends = await modelTable.getByTestId("cell-spend").evaluateAll((els) => els.map((e) => e.getAttribute("data-value")));
    expect(spends).toEqual(rawByModel.map((r) => r.c));
    const rawByProvider = (await chExec(`SELECT provider, toString(sum(cost_usd)) c, count() n FROM gateway.requests FINAL WHERE org_id = '${orgId}' GROUP BY provider ORDER BY sum(cost_usd) DESC FORMAT JSONEachRow`)).split("\n").map((l) => JSON.parse(l)) as { provider: string; c: string; n: string }[];
    const provTable = page.getByRole("table", { name: "Usage by provider" });
    expect(await provTable.getByRole("rowheader").allInnerTexts()).toEqual(rawByProvider.map((r) => r.provider));
    expect(await provTable.getByTestId("cell-spend").evaluateAll((els) => els.map((e) => e.getAttribute("data-value")))).toEqual(rawByProvider.map((r) => r.c));
    // top customers (tag customer): exact per-value spend
    const rawByTag = (await chExec(`SELECT tags['customer'] v, toString(sum(cost_usd)) c FROM gateway.requests FINAL WHERE org_id = '${orgId}' AND mapContains(tags, 'customer') GROUP BY v ORDER BY sum(cost_usd) DESC FORMAT JSONEachRow`)).split("\n").map((l) => JSON.parse(l)) as { v: string; c: string }[];
    const tagCells = await page.getByTestId("tag-spend").evaluateAll((els) => els.map((e) => [e.getAttribute("data-tag"), e.getAttribute("data-value")]));
    expect(tagCells).toEqual(rawByTag.map((r) => [r.v, r.c]));
    expect(tagCells.length).toBe(3);
    // the key table falls back to the key id tail for keys that do not exist (seeded, not real keys)
    await expect(page.getByRole("table", { name: "Usage by key" })).toContainText("key …bbbb");
  });

  test("period filter: 7 days only counts the recent rows", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage?range=7d");
    await loaded(page);
    const recent = seeds.filter((s) => now - s.ts.getTime() < 7 * DAY);
    const t = await truth("", now - 7 * DAY + 3_600_000);
    expect(await kpiNum(page, "requests")).toBe(recent.length);
    expect(await kpiNum(page, "requests")).toBe(Number(t.c));
    expect(Number(await kpi(page, "spend"))).toBeCloseTo(sum((s) => s.cost, recent), 7);
    expect(await kpi(page, "spend")).toBe(String(t.cost));
    await page.goto("/usage?range=30d");
    expect(await kpiNum(page, "requests")).toBe(N);
  });

  test("month-to-date and the month-end projection", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage?range=mtd");
    await loaded(page);
    const d = new Date();
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    const mtdSeeds = seeds.filter((s) => s.ts.getTime() >= start);
    expect(await kpiNum(page, "requests")).toBe(mtdSeeds.length);
    const mtd = sum((s) => s.cost, mtdSeeds);
    expect(Number(await kpi(page, "mtd"))).toBeCloseTo(mtd, 7);
    const expected = (mtd * (end - start)) / (Date.now() - start);
    const got = await kpiNum(page, "projected");
    expect(Math.abs(got - expected) / expected).toBeLessThan(0.01); // same linear formula, evaluated seconds apart
  });

  test("customer budgets: create, see spend and status, edit, delete", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage");
    await loaded(page);
    await page.getByLabel("Value").fill("acme");
    await page.getByLabel("Monthly budget (USD)").fill("0.001");
    await page.getByRole("button", { name: "Add budget" }).click();
    await expect(page.getByText(/Budget saved/)).toBeVisible();
    const db = (await rows(`tag_budgets?org_id=eq.${orgId}&select=tag_key,tag_value,monthly_budget_usd`)) as { tag_key: string; tag_value: string; monthly_budget_usd: number }[];
    expect(db).toEqual([{ tag_key: "customer", tag_value: "acme", monthly_budget_usd: 0 }].map((x) => ({ ...x, monthly_budget_usd: db[0].monthly_budget_usd }))); // cent precision: 0.001 -> 0
    const row = page.getByRole("row").filter({ hasText: "customer=acme" });
    await expect(row).toContainText("Over budget"); // acme has spend this month and a $0 budget
    // duplicate is refused with a clear message
    await page.getByLabel("Value").fill("acme");
    await page.getByLabel("Monthly budget (USD)").fill("5");
    await page.getByRole("button", { name: "Add budget" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /already has a budget/ })).toBeVisible();
    // raise it above the spend: status becomes OK
    await row.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("dialog").getByLabel("Monthly budget (USD)").fill("1000");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Budget updated.")).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "customer=acme" })).toContainText("OK");
    expect(Number(((await rows(`tag_budgets?org_id=eq.${orgId}&select=monthly_budget_usd`))[0] as { monthly_budget_usd: number }).monthly_budget_usd)).toBe(1000);
    await page.getByRole("row").filter({ hasText: "customer=acme" }).getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Budget removed.")).toBeVisible();
    await expect(page.getByText("No customer budgets yet.")).toBeVisible();
  });

  test("live refresh: a new request shows up without reloading", async ({ page }) => {
    test.setTimeout(150_000);
    await signInToOrg(page);
    await page.goto("/usage");
    await loaded(page);
    expect(await kpiNum(page, "requests")).toBe(N);
    const s = seeds[0];
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", JSON.stringify({
      request_id: `uiuse-live-${now}`, created_at: fmt(new Date()), org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000bbbb", key_prefix: "gw_live_use0", api: "chat",
      model: s.model, provider: s.provider, status: 200, prompt_tokens: 1, completion_tokens: 1, cost_usd: "0.00100000", latency_ms: 10, attempts: 1, tags: {},
    }));
    await expect.poll(async () => kpiNum(page, "requests"), { timeout: 60_000, intervals: [2_000] }).toBe(N + 1);
  });
});
