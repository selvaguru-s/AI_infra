import { expect, test, type Locator, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Logs UI e2e";
const OTHER_ORG = "00000000-0000-0000-0000-00000000f0f0"; // an org that is NOT the owner's: its rows must never show up
const N = 120;

type Seed = { i: number; ts: Date; model: string; provider: string; status: number; tags: Record<string, string>; cost: number; key: string; err: string };
const now = Date.now();
const seeds: Seed[] = Array.from({ length: N }, (_, i) => ({
  i,
  ts: new Date(now - (i * 20 + 5) * 60_000),
  model: ["gpt-5-mini", "gpt-5", "deepseek-v3.2"][i % 3],
  provider: ["openai", "openai", "deepseek"][i % 3],
  status: i % 15 === 0 ? 402 : i % 10 === 0 ? 500 : i % 7 === 0 ? 429 : 200,
  tags: (i % 4 === 0 ? { customer: "acme" } : i % 4 === 1 ? { customer: "globex" } : {}) as Record<string, string>,
  cost: ((i % 5) + 1) * 0.0001,
  key: i % 2 === 0 ? "gw_live_aaaa" : "gw_live_bbbb",
  err: i === 3 ? "=cmd|' /C calc'!A0" : "",
}));
const where = (f: (s: Seed) => boolean) => seeds.filter(f).length;

let orgId = "";
let projectId = "";
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

/** A fresh browser context starts on the default org: select the test org (wait for the server action to finish). */
async function signInToOrg(page: Page) {
  await signIn(page);
  const orgBtn = page.getByRole("combobox", { name: /Organization/ });
  if (!(await orgBtn.isVisible({ timeout: 15_000 }).catch(() => false))) await page.reload(); // dev server compiles pages on first visit
  await orgBtn.click();
  await page.getByRole("option", { name: ORG, exact: true }).click();
  await expect(page.getByRole("combobox", { name: /Organization/ })).toContainText(ORG);
}

/** Click a row until its drawer opens: in the dev server a click before React has hydrated the page does nothing. */
async function openDrawer(page: Page, row: Locator) {
  await expect(async () => {
    await row.click();
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 40_000 });
}

async function dataRows(page: Page) {
  await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  if ((await page.getByText("No requests match these filters.").count()) > 0) return 0; // the empty state renders as a row
  return (await page.getByRole("row").count()) - 1; // minus the header row
}

test.describe.serial("logs page", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "request_bodies"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id IN ('${orgId}','${OTHER_ORG}') SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: owner creates an org and project, ClickHouse is seeded", async ({ page }) => {
    await signIn(page);
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Logs project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const keyId = "00000000-0000-0000-0000-00000000aaaa";
    const line = (org: string, s: Seed, suffix: string) => JSON.stringify({
      request_id: `uilog-${suffix}-${s.i}`, created_at: fmt(s.ts), org_id: org, project_id: projectId, key_id: keyId, key_prefix: s.key, api: "chat", model_requested: s.model, model: s.model,
      provider: s.provider, credential_source: "platform", status: s.status, error_code: s.err, prompt_tokens: 10 + s.i, completion_tokens: 5, cost_usd: s.cost.toFixed(8),
      latency_ms: 100 + s.i, ttft_ms: s.i % 2 ? 40 : null, attempts: s.status === 500 ? 3 : 1, route_trail: s.status === 500 ? "openai=server_error,azure-openai=server_error,deepseek=server_error" : `${s.provider}=ok`, tags: s.tags,
    });
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [...seeds.map((s) => line(orgId, s, "mine")), ...seeds.slice(0, 60).map((s) => line(OTHER_ORG, s, "other"))].join("\n"));
    await chExec("INSERT INTO gateway.request_bodies SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", JSON.stringify({ request_id: "uilog-mine-5", created_at: fmt(seeds[5].ts), org_id: orgId, project_id: projectId, request_body: '{"messages":[{"role":"user","content":"hello BODY-MARKER"}]}', response_body: '{"choices":[{"message":{"content":"hi"}}]}', truncated: true }));
    expect(Number(await chExec(`SELECT count() FROM gateway.requests WHERE org_id = '${orgId}'`))).toBe(N);
  });

  test("pagination: 50 + 50 + 20 rows, no duplicates, only this org's rows", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=7d");
    const seen = new Set<string>();
    const sizes: number[] = [];
    for (let p = 0; p < 4; p++) {
      sizes.push(await dataRows(page));
      for (const t of await page.getByRole("rowheader").allInnerTexts()) seen.add(t);
      const older = page.getByRole("button", { name: "Older →" });
      if ((await older.count()) === 0) break;
      const firstBefore = await page.getByRole("rowheader").first().innerText();
      await older.click();
      await expect(page.getByRole("rowheader").first()).not.toHaveText(firstBefore); // the next page has loaded
    }
    expect(sizes).toEqual([50, 50, 20]);
    expect(seen.size).toBe(N); // every row exactly once: the other org's 60 rows (same models!) never appear
  });

  test("filters return exactly the matching rows", async ({ page }) => {
    await signInToOrg(page);
    const cases: [string, number][] = [
      ["status=budget", where((s) => s.status === 402)],
      ["status=server", where((s) => s.status >= 500)],
      ["status=ratelimit", where((s) => s.status === 429)],
      ["status=ok", where((s) => s.status < 400)],
      ["status=client", where((s) => s.status >= 400 && s.status < 500 && s.status !== 402 && s.status !== 429)],
      ["model=gpt-5-mini", where((s) => s.model === "gpt-5-mini")],
      ["provider=deepseek", where((s) => s.provider === "deepseek")],
      ["tag=customer%3Dacme", where((s) => s.tags.customer === "acme")],
      ["key=gw_live_bbbb", where((s) => s.key === "gw_live_bbbb")],
      ["minCost=0.0004", where((s) => s.cost >= 0.0004 - 1e-12)],
      ["model=gpt-5&tag=customer%3Dglobex&minCost=0.0002", where((s) => s.model === "gpt-5" && s.tags.customer === "globex" && s.cost >= 0.0002 - 1e-12)],
    ];
    for (const [q, want] of cases) {
      await page.goto(`/logs?range=7d&${q}`);
      const got = await dataRows(page);
      expect(got, q).toBe(Math.min(want, 50));
    }
    // time windows: only rows newer than 6 hours
    await page.goto("/logs?range=24h");
    expect(await dataRows(page)).toBe(Math.min(50, where((s) => now - s.ts.getTime() <= 24 * 3600_000)));
    // custom range: yesterday only (UTC)
    const y = new Date(now - 86_400_000).toISOString().slice(0, 10);
    const inY = where((s) => s.ts.toISOString().slice(0, 10) === y);
    await page.goto(`/logs?range=custom&from=${y}&to=${y}`);
    expect(await dataRows(page)).toBe(Math.min(inY, 50));
    // hostile input is ignored, never executed
    await page.goto(`/logs?range=7d&model=${encodeURIComponent("x'; DROP TABLE gateway.requests; --")}&org=${OTHER_ORG}&scope=org`);
    expect(await dataRows(page)).toBe(50);
    expect(Number(await chExec("SELECT count() FROM gateway.requests WHERE org_id = '" + orgId + "'"))).toBe(N);
  });

  test("filter controls drive the URL", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=7d");
    await page.getByRole("combobox", { name: /Status/ }).click();
    await page.getByRole("option", { name: "Over budget (402)" }).click();
    await page.getByLabel("Tag").fill("customer=acme");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(/status=budget/);
    await expect(page).toHaveURL(/tag=customer%3Dacme/);
    expect(await dataRows(page)).toBe(where((s) => s.status === 402 && s.tags.customer === "acme"));
    await page.getByRole("button", { name: "Reset" }).click();
    await expect(page).toHaveURL(/\/logs$/);
  });

  test("detail drawer: fields, routes tried, bodies when stored", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=7d&status=server");
    await dataRows(page);
    await openDrawer(page, page.getByRole("row").nth(1));
    const d = page.getByRole("dialog");
    await expect(d.getByText("Routes tried")).toBeVisible();
    await expect(d.getByText("azure-openai")).toBeVisible();
    await expect(d.getByText("server_error").first()).toBeVisible();
    await expect(d.getByText(/Bodies were not stored/)).toBeVisible();
    await page.keyboard.press("Escape");
    await page.goto("/logs?range=7d&model=gpt-5");
    await dataRows(page);
    await page.getByRole("rowheader", { name: /^20\d\d-/ }).first().waitFor();
    // request #5 has bodies (and was cut at 16 KB)
    await page.goto("/logs?range=7d");
    await dataRows(page);
    await openDrawer(page, page.getByRole("rowheader", { name: fmt(seeds[5].ts).slice(0, 19) }));
    await expect(page.getByRole("dialog").getByText("BODY-MARKER")).toBeVisible();
    await expect(page.getByRole("dialog").getByText(/cut at 16 KB/)).toBeVisible();
  });

  test("CSV export matches the filtered rows and neutralises formulas", async ({ page }) => {
    await signInToOrg(page);
    const res = await page.request.get("/logs/export?range=7d&status=server");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/csv");
    expect(res.headers()["content-disposition"]).toContain("attachment");
    const lines = (await res.text()).trim().split("\r\n");
    expect(lines[0].startsWith("time_utc,request_id,status")).toBe(true);
    expect(lines.length - 1).toBe(where((s) => s.status >= 500)); // header + exactly the matching rows
    const all = await (await page.request.get("/logs/export?range=7d")).text();
    expect(all.trim().split("\r\n").length - 1).toBe(N); // not capped at the 50-row page size, and no foreign rows
    expect(all).not.toContain("uilog-other");
    expect(all).toContain("'=cmd|"); // the seeded formula cell is prefixed so spreadsheets do not execute it
    expect(all).not.toMatch(/,=cmd\|/);
  });

  test("anonymous users cannot export", async ({ request }) => {
    const res = await request.get("/logs/export?range=7d", { maxRedirects: 0 });
    expect([302, 307, 308]).toContain(res.status());
    expect(res.headers()["location"]).toContain("/login");
  });

  test("detail drawer: says what the provider's content filter did (G1)", async ({ page }) => {
    const keyId = "00000000-0000-0000-0000-00000000aaaa";
    const mk = (id: string, ageMin: number, extra: Record<string, unknown>) => JSON.stringify({
      request_id: id, created_at: fmt(new Date(now - ageMin * 60_000)), org_id: orgId, project_id: projectId, key_id: keyId, key_prefix: "gw_live_aaaa", api: "chat",
      model_requested: "gpt-5-mini", model: "gpt-5-mini", provider: "azure-openai", credential_source: "platform", prompt_tokens: 5, completion_tokens: 0, cost_usd: "0.00000000",
      latency_ms: 90, attempts: 1, route_trail: "azure-openai=ok", tags: {}, ...extra });
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow",
      mk("uilog-filter-in", 2, { status: 400, error_code: "content_filter", filtered: "input", filter_detail: '{"hate":"high","jailbreak":"detected"}' }));
    await signInToOrg(page);
    await page.goto("/logs?range=7d&status=client"); // the only 4xx (not 402/429) row of this org
    await dataRows(page);
    await openDrawer(page, page.getByRole("row").nth(1));
    const d = page.getByRole("dialog");
    await expect(d.getByTestId("provider-filter")).toHaveText("Blocked the prompt: hate (high), jailbreak attempt");
    await expect(d.getByText("content_filter").first()).toBeVisible();
    await page.keyboard.press("Escape");
    // an ordinary row shows no filter line
    await page.goto("/logs?range=7d&status=server");
    await dataRows(page);
    await openDrawer(page, page.getByRole("row").nth(1));
    await expect(page.getByRole("dialog").getByTestId("provider-filter")).toHaveCount(0);
  });

  test("settings: privacy switch and retention are saved", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await page.getByText("Store prompt and response bodies", { exact: true }).click();
    await page.getByLabel(/Keep logs for/).fill("14");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();
    const o = (await rows(`orgs?id=eq.${orgId}&select=store_bodies,retention_days`))[0] as { store_bodies: boolean; retention_days: number };
    expect(o).toEqual({ store_bodies: true, retention_days: 14 });
    await page.getByLabel(/Keep logs for/).fill("0");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: /1 to 365/ })).toBeVisible();
  });
});
