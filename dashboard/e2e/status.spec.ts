import { execSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";

// The public status page. The dev stack's status worker would overwrite the snapshot we seed, so it is paused for this file
// and restarted afterwards. The page itself needs no sign-in: every test uses a fresh, anonymous browser context.
const KEY = "gw:status:v1";
const WORKER = "/tmp/gw-dev/statusworker";
const redis = (cmd: string) => execSync(`redis-cli ${cmd}`, { encoding: "utf8" }).trim();

const days = (n: number, status: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.now() - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    const s = status(i);
    return { date: d, status: s, uptime_pct: s === "no_data" ? 0 : s === "operational" ? 100 : 62.5, attempts: s === "no_data" ? 0 : 1000 };
  });

function snapshot(overall: string, openai: string) {
  const d = days(30, (i) => (i < 3 ? "no_data" : i === 20 ? "outage" : i === 21 ? "degraded" : "operational"));
  return {
    generated_at: new Date().toISOString(),
    window_seconds: 300,
    overall,
    providers: [
      { name: "azure-openai", status: "operational", attempts: 120, failures: 0, failure_rate_pct: 0, routes_open: 0, routes_total: 2 },
      { name: "openai", status: openai, reason: "circuit breaker open", attempts: 80, failures: 70, failure_rate_pct: 87.5, routes_open: 1, routes_total: 2 },
    ],
    models: [
      { name: "gpt-5-mini", status: overall === "outage" ? "outage" : "operational", requests: 200, errors: overall === "outage" ? 120 : 0, error_rate_pct: overall === "outage" ? 60 : 0 },
    ],
    history: { days: d.map((x) => x.date), providers: { openai: d, "azure-openai": days(30, () => "operational") } },
    incidents: [{ provider: "openai", status: "outage", started_at: new Date(Date.now() - 20 * 60_000).toISOString(), ended_at: null, peak_failure_rate_pct: 100 }],
  };
}

const seed = (s: unknown) => {
  execSync(`redis-cli -x SET ${KEY}`, { input: JSON.stringify(s), encoding: "utf8" }); // -x reads the value from stdin
  redis(`EXPIRE ${KEY} 600`);
};

test.describe.serial("public status page", () => {
  test.beforeAll(() => {
    test.skip(!existsSync(WORKER), "dev stack not built (make dev-up)");
    try { execSync("pkill -x statusworker"); } catch { /* not running */ }
  });
  test.afterAll(() => {
    redis(`DEL ${KEY}`);
    if (existsSync(WORKER)) spawn(WORKER, [], { detached: true, stdio: "ignore", env: { ...process.env, REDIS_URL: "redis://localhost:6379", CLICKHOUSE_URL: "http://localhost:8123" } }).unref();
  });

  test("a disruption: red banner, the failing provider, models, history and the ongoing incident", async ({ page }) => {
    seed(snapshot("outage", "outage"));
    await expect.poll(async () => {
      await page.goto("/status");
      return page.getByTestId("overall-banner").getAttribute("data-level");
    }, { timeout: 30_000, intervals: [2_000] }).toBe("outage");
    await expect(page).toHaveURL("http://localhost:3000/status"); // no redirect to /login: the page is public
    await expect(page.getByTestId("overall-banner")).toContainText("Service disruption");
    await expect(page.getByTestId("provider-status-openai")).toHaveText("Outage");
    await expect(page.getByTestId("provider-status-azure-openai")).toHaveText("Operational");
    await expect(page.getByRole("row").filter({ has: page.getByTestId("provider-openai") })).toContainText("87.5% failed (70 of 80)");
    await expect(page.getByText("1 of 2 routes circuit-broken")).toBeVisible();
    await expect(page.getByTestId("model-status-gpt-5-mini")).toHaveText("Outage");
    // history bars: 30 per provider; the seeded outage and degraded days are coloured
    const openaiRow = page.getByRole("row").filter({ has: page.getByTestId("provider-openai") });
    await expect(openaiRow.locator("div[title]")).toHaveCount(30);
    await expect(openaiRow.locator("div.bg-destructive")).toHaveCount(1);
    await expect(openaiRow.locator("div.bg-warning")).toHaveCount(1);
    await expect(openaiRow.locator("div.bg-secondary")).toHaveCount(3);
    await expect(page.getByRole("table", { name: "Recent incidents" })).toContainText("ongoing");
    await expect(page.getByRole("table", { name: "Recent incidents" })).toContainText("100%");
  });

  test("degraded and operational banners", async ({ page }) => {
    seed(snapshot("degraded", "outage")); // a provider is down but the models are fine: failover absorbed it
    await expect.poll(async () => { await page.goto("/status"); return page.getByTestId("overall-banner").getAttribute("data-level"); }, { timeout: 30_000, intervals: [2_000] }).toBe("degraded");
    await expect(page.getByTestId("overall-banner")).toContainText("Some systems are degraded");
    await expect(page.getByTestId("model-status-gpt-5-mini")).toHaveText("Operational");
    const ok = snapshot("operational", "operational");
    ok.incidents = [];
    seed(ok);
    await expect.poll(async () => { await page.goto("/status"); return page.getByTestId("overall-banner").getAttribute("data-level"); }, { timeout: 30_000, intervals: [2_000] }).toBe("operational");
    await expect(page.getByTestId("overall-banner")).toContainText("All systems operational");
    await expect(page.getByText("No incidents in the last 7 days.")).toBeVisible();
  });

  test("no snapshot: an honest 'unavailable' page, still public", async ({ page }) => {
    redis(`DEL ${KEY}`);
    await expect.poll(async () => { await page.goto("/status"); return page.getByTestId("overall-banner").getAttribute("data-level"); }, { timeout: 30_000, intervals: [2_000] }).toBe("unknown");
    await expect(page.getByTestId("overall-banner")).toContainText("Status is temporarily unavailable");
    await expect(page).toHaveURL("http://localhost:3000/status");
  });

  test("the page shows no tenant data and the JSON endpoint is public too", async ({ page, request }) => {
    seed(snapshot("operational", "operational"));
    await expect.poll(async () => { await page.goto("/status"); return page.getByTestId("overall-banner").getAttribute("data-level"); }, { timeout: 30_000, intervals: [2_000] }).toBe("operational");
    const text = await page.locator("main").innerText();
    expect(text).not.toMatch(/gw_live_|@|[0-9a-f]{8}-[0-9a-f]{4}-/);
    const res = await request.get("http://localhost:8086/status.json");
    expect(res.status()).toBe(200);
    expect(res.headers()["access-control-allow-origin"]).toBe("*");
    expect((await res.json()).overall).toBe("operational");
  });
});
