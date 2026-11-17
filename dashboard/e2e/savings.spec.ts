import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, patchRow, rows } from "./helpers";

// Module 3.5a: the Savings page shows each card from seeded traffic, with the dollar estimate the math promises.
const OWNER = "dash-owner@gateway.local";
const ORG = "Savings e2e";
let orgId = "";
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const ago = (min: number) => new Date(Date.now() - min * 60_000);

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

test.describe.serial("savings insights", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("empty org: no savings found", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Savings project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await page.goto("/savings");
    await expect(page.getByRole("heading", { name: "Savings", level: 1 })).toBeVisible();
    await expect(page.getByText("No savings found")).toBeVisible();
  });

  test("seeded traffic makes every card appear with the expected dollars", async ({ page }) => {
    const projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const base = { org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000cac2", key_prefix: "gw_live_sav1", api: "chat", provider: "openai", credential_source: "platform", status: 200, attempts: 1, latency_ms: 100, cache: "miss", tags: {}, source: "app", route_trail: "openai=ok" };
    const reqs: Record<string, unknown>[] = [];
    let i = 0;
    const add = (o: Record<string, unknown>) => reqs.push({ ...base, request_id: `sav-${i}`, created_at: fmt(ago(10 + i++)), model_requested: o.model, ...o });
    // repeats: 4 identical prompts at $0.10 each -> (4-1)/4 * 0.40 = $0.30
    for (let k = 0; k < 4; k++) add({ model: "gpt-5-mini", prompt_hash: "hrep", prompt_tokens: 20, completion_tokens: 200, cost_usd: "0.10000000" });
    // long system prompt without provider caching: 5 x (prompt 3000, completion 250, cost 0.20) -> 1.0 * (3000/4000) * 0.5 = $0.375
    for (let k = 0; k < 5; k++) add({ model: "gpt-5-mini", system_hash: "hsys", prompt_hash: `hl${k}`, prompt_tokens: 3000, completion_tokens: 250, cost_usd: "0.20000000" });
    // frontier model, tiny answers: 10 x cost 0.05 = 0.50 -> 0.8 * 0.50 = $0.40
    for (let k = 0; k < 10; k++) add({ model: "gpt-5", prompt_hash: `ht${k}`, prompt_tokens: 30, completion_tokens: 10, cost_usd: "0.05000000" });
    // max_tokens far above output: 5 requests
    for (let k = 0; k < 5; k++) add({ model: "claude-haiku-5-5", prompt_hash: `hm${k}`, prompt_tokens: 30, completion_tokens: 100, max_tokens_requested: 4000, cost_usd: "0.00100000" });
    // billed errors: 2 x 0.02 = $0.04
    for (let k = 0; k < 2; k++) add({ model: "claude-haiku-5-5", status: 500, prompt_hash: `he${k}`, cost_usd: "0.02000000" });
    // failovers: 3 requests with 2 attempts
    for (let k = 0; k < 3; k++) add({ model: "claude-haiku-5-5", attempts: 2, latency_ms: 900, prompt_hash: `hr${k}`, prompt_tokens: 30, completion_tokens: 100, cost_usd: "0.00100000" });
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", reqs.map((r) => JSON.stringify(r)).join("\n"));

    await signInToOrg(page);
    await page.goto("/savings");
    await expect(page.getByRole("heading", { name: "Savings", level: 1 })).toBeVisible();
    const card = (kind: string) => page.locator(`[data-testid="insight-card"][data-kind="${kind}"]`);
    const usd = async (kind: string) => Number(await card(kind).getAttribute("data-usd"));
    await expect(card("repeat-prompts")).toBeVisible();
    expect(await usd("repeat-prompts")).toBeCloseTo(0.3, 6);
    expect(await usd("provider-caching")).toBeCloseTo(0.375, 6);
    expect(await usd("frontier-tiny")).toBeCloseTo(0.4, 6);
    expect(await usd("billed-errors")).toBeCloseTo(0.04, 6);
    await expect(card("max-tokens")).toHaveAttribute("data-requests", "5");
    await expect(card("retries")).toHaveAttribute("data-requests", "3");
    expect(Number(await page.getByTestId("savings-total").getAttribute("data-value"))).toBeCloseTo(0.3 + 0.375 + 0.4 + 0.04, 6);
    await expect(page.getByTestId("savings-count")).toHaveText("6");
    await card("repeat-prompts").getByRole("link", { name: "Turn on the cache" }).click();
    await expect(page).toHaveURL(/\/settings/);
  });

  test("turning the exact cache on removes the repeats card", async ({ page }) => {
    const projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    expect(await patchRow(`projects?id=eq.${projectId}`, { cache_settings: { exact: { enabled: true, ttl_seconds: 3600, cache_nonzero_temperature: false } } })).toBeLessThan(300);
    await signInToOrg(page);
    await page.goto("/savings");
    await expect(page.getByTestId("savings-count")).toHaveText("5");
    await expect(page.locator('[data-testid="insight-card"][data-kind="repeat-prompts"]')).toHaveCount(0);
  });
});
