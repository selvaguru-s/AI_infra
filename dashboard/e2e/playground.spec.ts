import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Playground UI e2e";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;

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

test.describe.serial("playground", () => {
  test.beforeAll(async () => { await ensureUser(OWNER); await deleteOrgsNamed(ORG); });
  test.afterAll(async () => { await deleteOrgsNamed(ORG); });

  test("setup: an organization with a project", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const have = (await rows(`projects?org_id=eq.${orgId}&select=id`)) as { id: string }[];
    if (have.length === 0) await fetch(`${SB}/rest/v1/projects`, { method: "POST", headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json" }, body: JSON.stringify({ org_id: orgId, name: "play-app" }) });
  });

  test("the model list offers only models that can be called (not imported, undeployed ones)", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Playground" }).click();
    await expect(page.getByRole("heading", { name: "Playground" })).toBeVisible();
    await page.getByRole("combobox", { name: /Model/ }).click();
    await expect(page.getByRole("option", { name: /GPT-5 mini/ }).first()).toBeVisible(); // a model with a deployed route
    // imported Foundry models have a disabled route and no deployment (module C3b): they must not be offered, and neither must non-chat models
    await expect(page.getByRole("option", { name: /Kimi-K2\.5|Kimi-K2\.6/ })).toHaveCount(0); // imported, not deployed (kimi-k2.7-code and kimi-k3.1-pro are served, so they may appear)
    await expect(page.getByRole("option", { name: /FLUX|Whisper|Rerank/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  test("send a prompt, see the answer, and the request shows up in Logs and ticks the setup step", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Playground" }).click();
    await expect(page.getByRole("heading", { name: "Playground" })).toBeVisible();
    await expect(page.getByText(/through the gateway for project/)).toContainText("play-app");
    await page.getByLabel("Your message").fill("Say hello in five words");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("playground-result")).toBeVisible({ timeout: 40_000 });
    await expect(page.getByTestId("playground-text")).not.toBeEmpty();
    await expect(page.getByTestId("playground-result")).toContainText(/tokens in, \d+ tokens out/);

    // the playground key exists (named "Playground", used) and the home checklist noticed the first request
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const keys = (await rows(`api_keys?org_id=eq.${orgId}&select=name,last_used_at,revoked_at`)) as { name: string; last_used_at: string | null; revoked_at: string | null }[];
    expect(keys.filter((k) => k.name === "Playground")).toHaveLength(1);
    // "last used" is recorded in the background by the gateway
    await expect.poll(async () => ((await rows(`api_keys?org_id=eq.${orgId}&name=eq.Playground&select=last_used_at`)) as { last_used_at: string | null }[])[0]?.last_used_at, { timeout: 15_000 }).toBeTruthy();
    await page.goto("/get-started");
    await expect(page.getByTestId("step-request")).toHaveAttribute("data-done", "true");
  });

  test("an empty prompt cannot be sent and a second run reuses the same key", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/playground");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await page.getByLabel("Your message").fill("again please");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("playground-result")).toBeVisible({ timeout: 40_000 });
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const keys = (await rows(`api_keys?org_id=eq.${orgId}&name=eq.Playground&select=id`)) as { id: string }[];
    expect(keys).toHaveLength(1);
  });

  // Module 3.6: Compare mode. Three models answer the same prompt; the cost on each column equals the request log row.
  test("compare three models: answers, tokens, latency, and costs equal the log rows", async ({ page }) => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await signInToOrg(page);
    await page.goto("/playground");
    await page.getByRole("button", { name: "Compare models" }).click();
    await page.getByRole("button", { name: "Add model" }).click();
    await expect(page.getByRole("button", { name: "Add model" })).toBeVisible();
    await page.getByLabel("Your message").fill("Compare me: say hello in four words");
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    const cols = page.getByTestId("compare-column");
    await expect(cols).toHaveCount(3, { timeout: 60_000 });
    for (let i = 0; i < 3; i++) {
      await expect(cols.nth(i).getByTestId("compare-text")).not.toBeEmpty();
      await expect(cols.nth(i).getByTestId("compare-tokens")).toContainText(/\d+ in \/ \d+ out/);
      await expect(cols.nth(i).getByTestId("compare-latency")).toContainText(/ s$/);
    }
    // costs arrive once the request log has the rows
    for (let i = 0; i < 3; i++) await expect(cols.nth(i).getByTestId("compare-cost")).not.toHaveAttribute("data-usd", "", { timeout: 30_000 });
    const orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const logged = (await chExec(`SELECT model_requested, toString(cost_usd) AS cost FROM gateway.requests FINAL WHERE org_id = '${orgId}' AND source = 'playground' ORDER BY created_at DESC LIMIT 3 FORMAT JSONEachRow`))
      .split("\n").filter(Boolean).map((l) => JSON.parse(l) as { model_requested: string; cost: string });
    expect(logged).toHaveLength(3);
    for (const l of logged) {
      const col = page.locator(`[data-testid="compare-column"][data-model="${l.model_requested}"]`).first();
      expect(Number(await col.getByTestId("compare-cost").getAttribute("data-usd"))).toBeCloseTo(Number(l.cost), 8);
    }
    await expect(cols.first().getByRole("button", { name: "Copy as code" })).toBeVisible();
  });
});
