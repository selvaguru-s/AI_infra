import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

// Module 3.4c: cache settings in Settings, and the Usage "Caching" section equal to the raw ClickHouse rows.
const OWNER = "dash-owner@gateway.local";
const ORG = "Caching UI e2e";
const N = 60;
const now = Date.now();
type Seed = { i: number; ts: Date; model: string; cache: "hit" | "semantic" | "miss"; saved: number; savedTokens: number; cost: number };
const seeds: Seed[] = Array.from({ length: N }, (_, i) => {
  const cache = i % 5 === 0 ? "hit" : i % 7 === 0 ? "semantic" : "miss";
  return {
    i, ts: new Date(now - (i * 90 + 7) * 60_000), model: i % 2 ? "gpt-5-mini" : "claude-haiku-5-5", cache,
    saved: cache === "miss" ? 0 : 0.0001 * ((i % 4) + 1), savedTokens: cache === "miss" ? 0 : 50 + i, cost: cache === "miss" ? 0.0002 : 0,
  };
});
let orgId = "";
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

test.describe.serial("caching settings and analytics", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an org, a project and seeded traffic with exact and semantic hits", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Caching project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const body = seeds.map((s) => JSON.stringify({
      request_id: `uicache-${s.i}`, created_at: fmt(s.ts), org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000cac1",
      key_prefix: "gw_live_cac1", api: "chat", model_requested: s.model, model: s.model, provider: "openai", credential_source: "platform", status: 200,
      prompt_tokens: s.cache === "miss" ? 40 : 0, completion_tokens: s.cache === "miss" ? 10 : 0, cost_usd: s.cost.toFixed(8), saved_cost_usd: s.saved.toFixed(8),
      saved_tokens: s.savedTokens, latency_ms: 30, attempts: 1, route_trail: s.cache === "miss" ? "openai=ok" : "", cache: s.cache, tags: {},
    })).join("\n");
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", body);
    expect(Number(await chExec(`SELECT sum(requests) FROM gateway.requests_hourly WHERE org_id = '${orgId}'`))).toBe(N);
  });

  test("Usage > Caching equals the raw request log", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage?range=7d");
    await expect(page.getByRole("heading", { name: "Caching" })).toBeVisible();
    const [t] = (await chExec(`SELECT count() n, countIf(cache = 'hit') exact, countIf(cache = 'semantic') sem, toString(sum(saved_cost_usd)) saved, sum(saved_tokens) tok
      FROM gateway.requests FINAL WHERE org_id = '${orgId}' FORMAT JSONEachRow`)).split("\n").map((l) => JSON.parse(l));
    await expect(page.getByTestId("cache-exact")).toHaveText(Number(t.exact).toLocaleString());
    await expect(page.getByTestId("cache-semantic")).toHaveText(Number(t.sem).toLocaleString());
    await expect(page.getByTestId("cache-hit-rate")).toHaveText(`${(((Number(t.exact) + Number(t.sem)) / Number(t.n)) * 100).toFixed(1)}%`);
    expect(Number(await page.getByTestId("cache-saved").getAttribute("data-value"))).toBeCloseTo(Number(t.saved), 8);
    await expect(page.getByTestId("cache-saved-tokens")).toContainText(Number(t.tok).toLocaleString());

    const byModel = (await chExec(`SELECT model, count() n, countIf(cache = 'hit') exact, countIf(cache = 'semantic') sem, toString(sum(saved_cost_usd)) saved
      FROM gateway.requests FINAL WHERE org_id = '${orgId}' GROUP BY model FORMAT JSONEachRow`)).split("\n").map((l) => JSON.parse(l)) as { model: string; n: string; exact: string; sem: string; saved: string }[];
    const table = page.getByRole("table", { name: "Caching by model" });
    for (const m of byModel) {
      const row = table.locator(`[data-testid="cache-row"][data-key="${m.model}"]`);
      await expect(row).toHaveAttribute("data-requests", String(m.n));
      await expect(row).toHaveAttribute("data-exact", String(m.exact));
      await expect(row).toHaveAttribute("data-semantic", String(m.sem));
      expect(Number(await row.getAttribute("data-saved"))).toBeCloseTo(Number(m.saved), 8);
    }
    const days = Number(await chExec(`SELECT uniqExact(toDate(created_at, 'UTC')) FROM gateway.requests FINAL WHERE org_id = '${orgId}'`));
    await expect(page.getByRole("table", { name: "Caching by day" }).locator('[data-testid="cache-row"]')).toHaveCount(days);
  });

  test("Settings > Caching saves the project's cache settings", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/settings");
    await expect(page.getByRole("button", { name: "Save cache settings" })).toBeVisible();
    await page.getByRole("switch", { name: "Exact cache" }).click();
    await page.getByRole("switch", { name: "Semantic cache" }).click();
    await page.getByLabel(/Similarity needed/).fill("0.3");
    await page.getByRole("button", { name: "Save cache settings" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Similarity must be between 0.50 and 1.00." })).toBeVisible();
    await page.getByLabel(/Similarity needed/).fill("0.9");
    await page.getByLabel("Keep semantic answers for (minutes)").fill("30");
    await page.getByRole("button", { name: "Save cache settings" }).click();
    await expect(page.getByText(/Cache settings saved/)).toBeVisible();
    const [p] = (await rows(`projects?org_id=eq.${orgId}&select=cache_settings`)) as { cache_settings: unknown }[];
    expect(p.cache_settings).toEqual({
      exact: { enabled: true, ttl_seconds: 3600, cache_nonzero_temperature: false },
      semantic: { enabled: true, threshold: 0.9, ttl_seconds: 1800 },
      prompt_cache: { enabled: false },
    });
    await page.reload();
    await expect(page.getByRole("switch", { name: "Semantic cache" })).toBeChecked();
    await expect(page.getByLabel(/Similarity needed/)).toHaveValue("0.90");
  });
});
