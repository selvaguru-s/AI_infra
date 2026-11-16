import { expect, test, type Locator, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

// Module 3.2b: thumbs in the Logs drawer (through the gateway, which checks the request belongs to the org in ClickHouse),
// still there after a reload, and the Usage "Feedback by model" numbers equal the database.
const OWNER = "dash-owner@gateway.local";
const ORG = "Feedback UI e2e";
const now = Date.now();
const hex = (n: number) => n.toString(16).padStart(24, "0");
const SEEDS = [
  { id: `req_${hex(0xfeed01)}`, ts: new Date(now - 10 * 60_000), model: "gpt-5-mini", status: 200 },
  { id: `req_${hex(0xfeed02)}`, ts: new Date(now - 20 * 60_000), model: "claude-haiku-5-5", status: 200 },
  { id: `req_${hex(0xfeed03)}`, ts: new Date(now - 30 * 60_000), model: "gpt-5-mini", status: 500 },
];
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
let orgId = "";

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

async function openRequest(page: Page, seed: (typeof SEEDS)[number]) {
  const row: Locator = page.getByRole("rowheader", { name: fmt(seed.ts).slice(0, 19) });
  await expect(async () => {
    await row.click();
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 40_000 });
  const panel = page.getByTestId("feedback-panel");
  await expect(panel.getByText("Loading…")).toHaveCount(0, { timeout: 15_000 });
  return panel;
}

async function closeDrawer(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
}

test.describe.serial("feedback in Logs and Usage", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG); // feedback rows go with the org (on delete cascade)
    if (orgId) await chExec(`ALTER TABLE gateway.requests DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an org, a project and three logged requests", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Feedback project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const body = SEEDS.map((s) => JSON.stringify({
      request_id: s.id, created_at: fmt(s.ts), org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000fb01", key_prefix: "gw_live_fb00",
      api: "chat", model_requested: s.model, model: s.model, provider: "openai", credential_source: "platform", status: s.status, prompt_tokens: 10, completion_tokens: 5,
      cost_usd: "0.00010000", latency_ms: 120, attempts: 1, route_trail: s.status === 200 ? "openai=ok" : "openai=server_error", tags: {},
    })).join("\n");
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", body);
    expect(Number(await chExec(`SELECT count() FROM gateway.requests WHERE org_id = '${orgId}'`))).toBe(3);
  });

  test("thumb a request down with a note; it is still there after a reload", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=24h");
    await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
    let panel = await openRequest(page, SEEDS[0]);
    await expect(panel.getByText("No feedback on this request yet.")).toBeVisible();
    await panel.getByLabel("Note (optional)").fill("wrong category");
    await panel.getByRole("button", { name: "Bad answer" }).click();
    await expect(page.getByText("Thanks, rating saved.")).toBeVisible();
    await expect(panel.getByTestId("feedback-list")).toContainText("Bad");
    await expect(panel.getByTestId("feedback-list")).toContainText("You");
    await expect(panel.getByTestId("feedback-list")).toContainText("wrong category");
    await expect(panel.getByRole("button", { name: "Bad answer" })).toHaveAttribute("aria-pressed", "true");

    await page.reload();
    await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
    panel = await openRequest(page, SEEDS[0]);
    await expect(panel.getByTestId("feedback-list")).toContainText("wrong category");
    await expect(panel.getByRole("button", { name: "Bad answer" })).toHaveAttribute("aria-pressed", "true");
    await expect(panel.getByLabel("Note (optional)")).toHaveValue("wrong category");

    const stored = await rows(`feedback?org_id=eq.${orgId}&request_id=eq.${SEEDS[0].id}&select=rating,comment,source,model`);
    expect(stored).toEqual([{ rating: -1, comment: "wrong category", source: "dashboard", model: "gpt-5-mini" }]);
  });

  test("thumb up, take it back, thumb up again; failed requests cannot be rated", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=24h");
    let panel = await openRequest(page, SEEDS[1]);
    await panel.getByRole("button", { name: "Good answer" }).click();
    await expect(panel.getByRole("button", { name: "Good answer" })).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("button", { name: "Good answer" }).click(); // pressing it again removes it
    await expect(panel.getByText("No feedback on this request yet.")).toBeVisible();
    await panel.getByRole("button", { name: "Good answer" }).click();
    await expect(panel.getByRole("button", { name: "Good answer" })).toHaveAttribute("aria-pressed", "true");
    await closeDrawer(page);

    panel = await openRequest(page, SEEDS[2]);
    await expect(panel.getByText("Failed requests cannot be rated.")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Good answer" })).toHaveCount(0);
  });

  test("Usage shows feedback by model, equal to the database", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/usage?range=7d");
    await expect(page.getByRole("heading", { name: "Feedback by model" })).toBeVisible();
    const db = (await rows(`feedback?org_id=eq.${orgId}&select=model,rating`)) as { model: string; rating: number }[];
    for (const model of ["gpt-5-mini", "claude-haiku-5-5"]) {
      const mine = db.filter((r) => r.model === model);
      const row = page.locator(`[data-testid="feedback-row"][data-model="${model}"]`);
      await expect(row).toHaveAttribute("data-ratings", String(mine.length));
      await expect(row).toHaveAttribute("data-ups", String(mine.filter((r) => r.rating === 1).length));
      await expect(row).toHaveAttribute("data-downs", String(mine.filter((r) => r.rating === -1).length));
    }
    await expect(page.locator('[data-testid="feedback-row"][data-model="gpt-5-mini"]')).toContainText("0%");
    await expect(page.locator('[data-testid="feedback-row"][data-model="claude-haiku-5-5"]')).toContainText("100%");
  });
});
