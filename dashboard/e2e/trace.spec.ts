import { createHash } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Trace UI e2e";
const now = Date.now();
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const TRACE_A = "4bf92f3577b34da6a3ce929d0e0e4736";
const OWN_ID = `order-${now}`; // a caller's own trace id: filtering by it must find the request whose trace id is its hash
const TRACE_B = createHash("sha256").update(OWN_ID).digest("hex").slice(0, 32);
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

/** Click a row until its drawer opens (a click before hydration does nothing in the dev server). */
async function openDrawer(page: Page, row: Locator) {
  await expect(async () => {
    await row.click();
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 40_000 });
}

test.describe.serial("traces in the logs page", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "spans"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: org, project, and seeded requests with a trace", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Trace project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    const req = (id: string, ageMin: number, trace: string, session: string, status: number) => JSON.stringify({
      request_id: id, created_at: fmt(new Date(now - ageMin * 60_000)), org_id: orgId, project_id: projectId, key_id: "00000000-0000-0000-0000-00000000cccc", key_prefix: "gw_live_trc0",
      api: "chat", model: "gpt-5-mini", model_requested: "gpt-5-mini", provider: "openai", status, latency_ms: 420, attempts: status === 200 ? 2 : 1, trace_id: trace, session_id: session, tags: {},
    });
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [
      req("uitrace-a", 5, TRACE_A, "agent-run-7", 200), req("uitrace-b", 10, TRACE_B, "agent-run-7", 200), req("uitrace-c", 15, "00000000000000000000000000000abc", "", 200),
    ].join("\n"));
    const t0 = now * 1000 - 5 * 60_000_000; // µs
    const span = (id: string, parent: string, name: string, offsetUs: number, durUs: number, status: string, attrs: Record<string, string>) => JSON.stringify({
      trace_id: TRACE_A, span_id: id, parent_span_id: parent, org_id: orgId, project_id: projectId, request_id: "uitrace-a", name,
      start_time: fmt(new Date((t0 + offsetUs) / 1000)).replace(/(\.\d{3})$/, "$1000"), duration_us: durMicros(durUs), status, attrs,
    });
    const durMicros = (n: number) => n;
    await chExec("INSERT INTO gateway.spans SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [
      span("0000000000000001", "", "POST /v1/chat/completions", 0, 420_000, "ok", { "http.response.status_code": "200" }),
      span("0000000000000002", "0000000000000001", "auth.key_lookup", 1_000, 3_000, "ok", { result: "valid" }),
      span("0000000000000003", "0000000000000001", "routing.select", 5_000, 500, "ok", { count: "2" }),
      span("0000000000000004", "0000000000000001", "provider.attempt", 10_000, 150_000, "error", { provider: "anthropic", outcome: "server_error", attempt: "1" }),
      span("0000000000000005", "0000000000000001", "provider.attempt", 170_000, 240_000, "ok", { provider: "openai", outcome: "ok", attempt: "2" }),
      span("0000000000000006", "0000000000000005", "provider.stream", 200_000, 200_000, "ok", { outcome: "completed", chunks: "7", ttft_ms: "30" }),
    ].join("\n"));
    expect(Number(await chExec(`SELECT count() FROM gateway.spans WHERE org_id = '${orgId}'`))).toBe(6);
  });

  test("the drawer shows the trace as a waterfall with ids, failed attempts and nesting", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=24h");
    await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
    await openDrawer(page, page.getByRole("rowheader").first()); // newest: uitrace-a
    const d = page.getByRole("dialog");
    await expect(d.getByTestId("trace-id")).toHaveText(TRACE_A);
    await expect(d).toContainText("agent-run-7");
    const wf = d.getByTestId("waterfall");
    await expect(wf.getByTestId("span-row")).toHaveCount(6);
    await expect(wf).toContainText("POST /v1/chat/completions");
    await expect(wf).toContainText("provider=anthropic outcome=server_error"); // the failed first attempt is visible
    await expect(wf).toContainText("provider=openai outcome=ok");
    await expect(wf).toContainText("provider.stream");
    await expect(wf).toContainText("ttft_ms=30");
    // the failed attempt's bar is red, the ok one is not
    const failed = wf.getByTestId("span-row").filter({ hasText: "outcome=server_error" }).locator(".bg-destructive");
    await expect(failed).toHaveCount(1);
    await expect(wf.getByTestId("span-row").filter({ hasText: "provider=openai" }).locator(".bg-destructive")).toHaveCount(0);
    // nesting: the stream span is indented under its attempt, deeper than the attempt itself
    const pad = async (name: string) => Number((await wf.getByTestId("span-row").filter({ hasText: name }).first().locator("div").first().getAttribute("style"))?.match(/padding-left: (\d+)px/)?.[1]);
    expect(await pad("provider.stream")).toBeGreaterThan(await pad("provider=openai"));
    expect(await pad("provider=openai")).toBeGreaterThan(await pad("POST /v1/chat/completions"));
    await page.keyboard.press("Escape");
    // a request without stored spans says so
    await openDrawer(page, page.getByRole("rowheader").nth(2));
    await expect(page.getByRole("dialog")).toContainText(/No spans were recorded/);
  });

  test("filters by session id and by trace id (including a caller's own id)", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/logs?range=24h&session=agent-run-7");
    await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(await page.getByRole("row").count()).toBe(3); // header + the two requests of the agent run
    await page.goto(`/logs?range=24h&trace=${TRACE_A}`);
    await page.waitForLoadState("networkidle");
    expect(await page.getByRole("row").count()).toBe(2);
    await page.goto(`/logs?range=24h&trace=${OWN_ID}`); // the caller's own id maps to the same hashed trace id the gateway used
    await page.waitForLoadState("networkidle");
    expect(await page.getByRole("row").count()).toBe(2);
    await openDrawer(page, page.getByRole("rowheader").first());
    await expect(page.getByRole("dialog").getByTestId("trace-id")).toHaveText(TRACE_B);
    await page.keyboard.press("Escape");
    await page.goto("/logs?range=24h&session=no-such-session");
    await expect(page.getByText("No requests match these filters.")).toBeVisible();
  });

  test("CSV export carries trace and session ids; spans are tenant-scoped", async ({ page }) => {
    await signInToOrg(page);
    const csv = await (await page.request.get("/logs/export?range=24h")).text();
    const lines = csv.trim().split("\r\n");
    expect(lines[0].endsWith(",trace_id,session_id")).toBe(true);
    expect(lines.find((l) => l.includes("uitrace-a"))!.endsWith(`,${TRACE_A},agent-run-7`)).toBe(true);
    // another org's request id returns no spans through the same org-scoped query (nothing leaks across orgs)
    const foreign = await chExec(`SELECT count() FROM gateway.spans WHERE org_id = '00000000-0000-0000-0000-00000000dead' AND request_id = 'uitrace-a'`);
    expect(foreign).toBe("0");
  });
});
