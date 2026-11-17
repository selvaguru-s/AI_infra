import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Module 3.12b: the Recommendations page against request rows and score rows with known values. The expected savings are computed here
// from the real route prices (the markup is the same for every model, so it cancels in the ratio).
const OWNER = "dash-owner@gateway.local";
const ORG = "Advisor UI e2e";
let orgId = "", projectId = "";
const HOUR = 3_600_000;
const now = Date.now();
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

type Seed = { uc: string; model: string; n: number; pt: number; ct: number; cost: number; source?: string; status?: number };
const SEEDS: Seed[] = [
  { uc: "classification", model: "gpt-5", n: 100, pt: 2000, ct: 200, cost: 0.1 }, // $10 in 30 days
  { uc: "code", model: "gpt-5", n: 50, pt: 1000, ct: 500, cost: 0.05 }, // same requested model, but only 10 scored samples
  { uc: "qa", model: "gpt-5-mini", n: 25, pt: 500, ct: 100, cost: 0.01 }, // no tenant scores at all
  { uc: "summarization", model: "gpt-5", n: 5, pt: 500, ct: 100, cost: 0.01 }, // too few requests: no card
  { uc: "classification", model: "gpt-5", n: 40, pt: 2000, ct: 200, cost: 0.1, source: "playground" }, // our own tests: not counted
  { uc: "classification", model: "gpt-5", n: 30, pt: 2000, ct: 200, cost: 0.1, status: 500 }, // failed: not counted
];

async function price(model: string) {
  const r = (await rows(`model_routes?select=priority,input_price,output_price,models!inner(public_name,owner_org_id)&models.public_name=eq.${model}&models.owner_org_id=is.null&order=priority&limit=1`)) as { input_price: string; output_price: string }[];
  return { input: Number(r[0].input_price), output: Number(r[0].output_price) };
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

test.describe.serial("recommendations", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "request_bodies", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an organization, a project, traffic and scores", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Advisor project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as unknown[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    let i = 0;
    const lines: string[] = [];
    for (const s of SEEDS) {
      for (let k = 0; k < s.n; k++, i++) {
        lines.push(JSON.stringify({
          request_id: `req_ad${i.toString().padStart(4, "0")}`, created_at: fmt(new Date(now - (2 + (i % 40)) * HOUR)), org_id: orgId, project_id: projectId,
          key_id: "00000000-0000-0000-0000-00000000cafe", key_prefix: "gw_live_ad01", api: "chat", model_requested: s.model, model: s.model, provider: "openai", credential_source: "platform",
          status: s.status ?? 200, prompt_tokens: s.pt, completion_tokens: s.ct, cost_usd: s.cost.toFixed(8), latency_ms: 100, attempts: 1, cache: "miss", tags: {}, source: s.source ?? "app", use_case: s.uc }));
      }
    }
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", lines.join("\n"));
    const score = (model: string, task: string, q: number, n: number) => ({ org_id: orgId, model, task, quality: q, tenant_quality: q, samples: n, sources: { evals: n } });
    await insertRows("model_task_scores", [score("gpt-5", "classification", 0.94, 60), score("gpt-5-nano", "classification", 0.93, 40), score("gpt-5", "code", 0.9, 10)]);
    // a dataset so the evaluation wizard has something to start from
    const ds = (await insertRows("datasets", { org_id: orgId, project_id: projectId, name: "advisor-set" }))[0].id as string;
    await insertRows("dataset_items", [{ org_id: orgId, dataset_id: ds, input_messages: [{ role: "user", content: "hello" }], original_answer: "hi" }]);
  });

  test("the cards equal the request log, and the option's saving is computed from the real prices", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/advisor");
    await expect(page.getByRole("heading", { name: "Recommendations", level: 1 })).toBeVisible();
    const cards = page.getByTestId("advisor-card");
    const shown = await cards.evaluateAll((els) => els.map((e) => `${e.getAttribute("data-usecase")}|${e.getAttribute("data-model")}|${e.getAttribute("data-status")}`));
    expect(shown.sort()).toEqual(["classification|gpt-5|ok", "code|gpt-5|insufficient", "qa|gpt-5-mini|insufficient"]); // 5-request use case, playground and failed rows are not cards

    const cls = page.locator('[data-testid="advisor-card"][data-usecase="classification"]');
    await expect(cls).toHaveAttribute("data-requests", "100");
    expect(Number(await cls.getAttribute("data-cost"))).toBeCloseTo(10, 6);
    await expect(cls.getByTestId("advisor-quality")).toHaveText("0.94");
    await expect(cls).toContainText("60 scored");

    const big = await price("gpt-5"), small = await price("gpt-5-nano");
    const ratio = (100 * 2000 * small.input + 100 * 200 * small.output) / (100 * 2000 * big.input + 100 * 200 * big.output);
    expect(ratio, "the real prices must make gpt-5-nano at least 30% cheaper for this test").toBeLessThanOrEqual(0.7);
    const opt = cls.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]');
    await expect(opt).toHaveAttribute("data-kind", "cheaper");
    expect(Number(await opt.getAttribute("data-savings-pct"))).toBeCloseTo(1 - ratio, 6);
    expect(Number(await opt.getAttribute("data-savings-usd"))).toBeCloseTo(10 * (1 - ratio), 5);
    await expect(opt).toContainText(`save about ${Math.round((1 - ratio) * 100)}%`);
    await expect(opt).toContainText("quality 0.93 vs 0.94");
    await expect(opt).not.toContainText("our estimate"); // 40 of the tenant's own samples
    await expect(opt.getByRole("button", { name: "Apply" })).toBeVisible();

    // not enough data: no options, a way to get the data
    const code = page.locator('[data-testid="advisor-card"][data-usecase="code"]');
    await expect(code).toContainText("Not enough data: 10 of 30 scored samples");
    await expect(code.getByTestId("advisor-option")).toHaveCount(0);
    await expect(code.getByRole("link", { name: "Run an eval" })).toHaveAttribute("href", "/evals/new?candidates=gpt-5");
    await expect(page.locator('[data-testid="advisor-card"][data-usecase="qa"]')).toContainText("Not enough data: 0 of 30");
    // the headline total is the best cheaper option of each card
    const best = Math.max(...(await cls.getByTestId("advisor-option").evaluateAll((els) => els.filter((e) => e.getAttribute("data-kind") === "cheaper").map((e) => Number(e.getAttribute("data-savings-usd"))))));
    expect(Number(await page.getByTestId("advisor-total").getAttribute("data-value"))).toBeCloseTo(best, 6);
  });

  test("Confirm with an eval opens the wizard with both models chosen", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/advisor");
    await page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("link", { name: "Confirm with an eval" }).click();
    await expect(page).toHaveURL(/\/evals\/new\?candidates=gpt-5,gpt-5-nano/);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByRole("main")).toContainText("gpt-5-nano");
    await expect(page.getByRole("main")).toContainText("gpt-5, gpt-5-nano");
  });

  test("Apply warns about the other use cases, then creates one project rule; a second Apply is refused", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/advisor");
    await page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("button", { name: "Apply" }).click();
    const dlg = page.getByRole("dialog");
    await expect(dlg).toContainText("Use gpt-5-nano instead of gpt-5?");
    await expect(dlg.getByRole("note")).toContainText("also changes: Code (50 requests)");
    await dlg.getByRole("button", { name: "Cancel" }).click();
    expect(await rows(`model_rules?org_id=eq.${orgId}&select=id`)).toHaveLength(0); // cancelling creates nothing
    await page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("button", { name: "Apply" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Create rule" }).click();
    await expect(page.getByText(/Rule created: requests for gpt-5 in Advisor project now use gpt-5-nano/)).toBeVisible();
    const r = (await rows(`model_rules?org_id=eq.${orgId}&select=scope,scope_id,pattern,action,target,enabled,note`)) as Record<string, unknown>[];
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ scope: "project", scope_id: projectId, pattern: "gpt-5", action: "model", target: "gpt-5-nano", enabled: true });
    expect(String(r[0].note)).toContain("Classification: quality 0.93 vs 0.94");
    await page.getByTestId("advisor-card").first().waitFor();
    await page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("button", { name: "Apply" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Create rule" }).click();
    await expect(page.getByText("This project already has a rule for gpt-5.")).toBeVisible();
    expect(await rows(`model_rules?org_id=eq.${orgId}&select=id`)).toHaveLength(1);
    await page.goto("/rules");
    await expect(page.getByText("Applied from Recommendations").first()).toBeVisible();
  });

  test("the populated page and the Apply dialog are accessible and fit a phone, in light and dark", async ({ page }) => {
    test.setTimeout(240_000);
    await signInToOrg(page);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => localStorage.setItem("gw-theme", t), theme);
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto("/advisor");
      await expect(page.getByTestId("advisor-card").first()).toBeVisible();
      await page.waitForTimeout(700);
      const scan = async (what: string) => {
        const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
        expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${what} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
      };
      await scan("cards");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); // no sideways scrolling on a phone
      await page.locator('[data-testid="advisor-option"][data-model="gpt-5-nano"]').getByRole("button", { name: "Apply" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await scan("dialog");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
    }
  });
});
