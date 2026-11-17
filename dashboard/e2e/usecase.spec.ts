import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Module 3.11b: the "By use case" breakdown in Usage and the use-case filter in Logs, against request rows with known labels.
const OWNER = "dash-owner@gateway.local";
const ORG = "Use case UI e2e";
let orgId = "", projectId = "", otherProjectId = "";
const HOUR = 3_600_000;
const now = Date.now();
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

type Seed = { uc: string; n: number; cost: number; difficulty: number; language: string; errors?: number; source?: string; project?: "main" | "other"; latency?: number };
const SEEDS: Seed[] = [
  { uc: "translation", n: 40, cost: 0.001, difficulty: 2, language: "fr", latency: 120 },
  { uc: "code", n: 25, cost: 0.002, difficulty: 3, language: "en", errors: 3, latency: 300 },
  { uc: "summarization", n: 15, cost: 0.0005, difficulty: 4, language: "en", latency: 200 },
  { uc: "", n: 10, cost: 0.001, difficulty: 0, language: "", errors: 10, latency: 50 }, // never labelled: all failed
  { uc: "code", n: 5, cost: 0.002, difficulty: 3, language: "en", source: "playground" }, // system-key traffic: not counted
  { uc: "qa", n: 6, cost: 0.0001, difficulty: 1, language: "es", project: "other", latency: 80 }, // another project: only in the org scope
];

/** What the page must show for a scope, computed here from the seeds. */
function truth(scope: "project" | "org") {
  const out = new Map<string, { requests: number; errors: number; cost: number; diffSum: number; diffN: number }>();
  for (const s of SEEDS) {
    if ((s.source ?? "app") !== "app") continue;
    if (scope === "project" && s.project === "other") continue;
    const r = out.get(s.uc) ?? { requests: 0, errors: 0, cost: 0, diffSum: 0, diffN: 0 };
    r.requests += s.n; r.errors += s.errors ?? 0; r.cost += s.n * s.cost;
    if (s.difficulty > 0) { r.diffSum += s.n * s.difficulty; r.diffN += s.n; }
    out.set(s.uc, r);
  }
  return out;
}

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

test.describe.serial("use cases", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "request_bodies", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an organization, two projects and labelled requests", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Use case project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as unknown[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    otherProjectId = (await insertRows("projects", { org_id: orgId, name: "Other project" }))[0].id as string;
    let i = 0;
    const lines: string[] = [];
    for (const s of SEEDS) {
      for (let k = 0; k < s.n; k++, i++) {
        const failed = k < (s.errors ?? 0);
        lines.push(JSON.stringify({
          request_id: `req_uc${i.toString().padStart(4, "0")}`, created_at: fmt(new Date(now - (2 + (i % 40)) * HOUR)), org_id: orgId, project_id: s.project === "other" ? otherProjectId : projectId,
          key_id: "00000000-0000-0000-0000-00000000cafe", key_prefix: "gw_live_uc01", api: "chat", model_requested: "gpt-5-mini", model: "gpt-5-mini", provider: "openai", credential_source: "platform",
          status: failed ? 500 : 200, prompt_tokens: 10, completion_tokens: 5, cost_usd: s.cost.toFixed(8), latency_ms: s.latency ?? 100, attempts: 1, cache: "miss", tags: {},
          source: s.source ?? "app", use_case: s.uc, difficulty: s.difficulty, language: s.language }));
      }
    }
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", lines.join("\n"));
  });

  test("Usage > By use case equals the request log, for the project and for the whole organization", async ({ page }) => {
    await signInToOrg(page);
    for (const scope of ["project", "org"] as const) {
      await page.goto(`/usage?range=7d&scope=${scope}`);
      await expect(page.getByRole("heading", { name: "By use case" })).toBeVisible();
      const table = page.getByRole("table", { name: "Usage by use case" });
      await expect(table).toBeVisible();
      const t = truth(scope);
      const shown = await page.getByTestId("usecase-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-usecase")));
      expect([...shown].sort()).toEqual([...t.keys()].sort()); // the playground rows never show up as a use case of their own
      for (const [uc, v] of t) {
        const row = page.locator(`[data-testid="usecase-row"][data-usecase="${uc}"]`);
        await expect(row, `${scope} ${uc}`).toHaveAttribute("data-requests", String(v.requests));
        await expect(row).toHaveAttribute("data-errors", String(v.errors));
        expect(Number(await row.getAttribute("data-cost"))).toBeCloseTo(v.cost, 7);
        if (v.diffN > 0) expect(Number(await row.getAttribute("data-difficulty"))).toBeCloseTo(v.diffSum / v.diffN, 5); else await expect(row).toHaveAttribute("data-difficulty", "");
      }
      // shares add up to the total of the rows
      const total = [...t.values()].reduce((a, r) => a + r.requests, 0);
      const tr = page.locator('[data-testid="usecase-row"][data-usecase="translation"]');
      await expect(tr).toContainText(`${((t.get("translation")!.requests / total) * 100).toFixed(1)}%`);
    }
    await page.goto("/usage?range=7d&scope=project");
    await expect(page.locator('[data-testid="usecase-row"][data-usecase=""]')).toContainText("Not labelled");
    await expect(page.locator('[data-testid="usecase-row"][data-usecase="translation"]')).toContainText("Translation");
    await expect(page.locator('[data-testid="usecase-row"][data-usecase="translation"]')).toContainText("fr");
  });

  test("a row opens the Logs filtered to that use case; the filter and the drawer show the labels", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage?range=7d&scope=project");
    await page.locator('[data-testid="usecase-row"][data-usecase="translation"]').getByRole("link", { name: "Translation" }).click();
    await expect(page).toHaveURL(/\/logs\?.*useCase=translation/);
    await expect(page.getByRole("heading", { name: "Logs", level: 1 })).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(40);
    await page.locator("tbody tr").first().click();
    const dlg = page.getByRole("dialog");
    await expect(dlg.getByTestId("use-case")).toHaveText("Translation");
    await expect(dlg).toContainText("2 of 5 (Easy)");
    await expect(dlg).toContainText("fr");
    await page.keyboard.press("Escape");

    // the "Not labelled" filter shows exactly the requests that have no label (here: the 10 that failed)
    await page.goto("/logs?range=7d&scope=project&useCase=none");
    await expect(page.locator("tbody tr")).toHaveCount(10); // the 10 that failed and never got a label (the playground rows have one)
    // another use case
    await page.goto("/logs?range=7d&scope=project&useCase=code");
    await expect(page.locator("tbody tr")).toHaveCount(25 + 5);
    // anything that is not a known label is ignored (all requests are shown, 50 per page)
    await page.goto("/logs?range=7d&scope=project&useCase=nonsense");
    await expect(page.locator("tbody tr")).toHaveCount(50);
  });

  test("the Logs filter control sets the use case", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=7d&scope=project");
    await page.getByRole("combobox", { name: /^Use case/ }).click();
    await page.getByRole("option", { name: "Summarization" }).click();
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page).toHaveURL(/useCase=summarization/);
    await expect(page.locator("tbody tr")).toHaveCount(15);
  });
});
