import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";

// Phase 4 G15: the Security events page. ClickHouse is seeded with known findings and requests; every number on the page must match what was seeded,
// another organization's rows and another project's rows must not leak in, and the page must pass axe in both themes at 390 px.
const OWNER = "security-events-owner-e2e@gateway.local";
const OTHER_ORG = "00000000-0000-0000-0000-00000000f1f1";
const OTHER_PROJECT = "00000000-0000-0000-0000-00000000e2e2";
const KEY_A = "00000000-0000-0000-0000-0000000000a1";
const KEY_B = "00000000-0000-0000-0000-0000000000b2";
const KEY_C = "00000000-0000-0000-0000-0000000000c3";
let orgId = "";
let projectId = "";
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString().replace("T", " ").replace("Z", "");
const day = (hours: number) => new Date(now - hours * 3_600_000).toISOString().slice(0, 10);

type Ev = { req: string; hours: number; guardrail: string; label: string; action: string; count?: number; key?: string; project?: string; org?: string; user?: string };
const events: Ev[] = [
  { req: "ev-1", hours: 2, guardrail: "secrets", label: "secret", action: "block", key: KEY_A, user: "ana" },
  { req: "ev-2", hours: 3, guardrail: "secrets", label: "secret", action: "block", key: KEY_A, user: "ana" },
  { req: "ev-3", hours: 30, guardrail: "secrets", label: "secret", action: "block", key: KEY_A },
  { req: "ev-4", hours: 4, guardrail: "pii", label: "email", action: "mask", count: 2, key: KEY_A, user: "ana" },
  { req: "ev-4", hours: 4, guardrail: "pii", label: "phone", action: "mask", key: KEY_A, user: "ana" }, // a second finding in the same request
  { req: "ev-5", hours: 5, guardrail: "pii", label: "name", action: "flag", key: KEY_B, user: "bo" },
  { req: "ev-6", hours: 6, guardrail: "pii", label: "name", action: "flag", key: KEY_B, user: "bo" },
  { req: "ev-7", hours: 7, guardrail: "injection", label: "injection.user", action: "flag", key: KEY_B },
  { req: "ev-8", hours: 8, guardrail: "injection", label: "injection.tool_result", action: "flag", key: KEY_B },
  { req: "ev-9", hours: 9, guardrail: "topic", label: "No crypto", action: "flag", key: KEY_B },
  { req: "ev-10", hours: 10, guardrail: "harm", label: "toxic", action: "skipped", key: KEY_B },
  { req: "unc-1", hours: 2, guardrail: "harm", label: "unavailable", action: "skipped", key: KEY_C }, // the toxicity model could not run for this request (M1)
  { req: "unc-2", hours: 3, guardrail: "harm", label: "unavailable", action: "skipped", key: KEY_C },
  { req: "ev-old", hours: 24 * 10, guardrail: "secrets", label: "secret", action: "block", key: KEY_A }, // outside 7 days, inside 30
  { req: "ev-other-project", hours: 2, guardrail: "pii", label: "email", action: "flag", key: KEY_B, project: OTHER_PROJECT },
  { req: "ev-other-org", hours: 2, guardrail: "secrets", label: "secret", action: "block", key: KEY_A, org: OTHER_ORG, project: OTHER_PROJECT },
];
type Rq = { req: string; hours: number; flags?: string; filtered?: string; key?: string; user?: string; org?: string; project?: string; sec?: boolean };
const requests: Rq[] = [
  ...events.map((e) => ({ req: e.req, hours: e.hours, key: e.key, user: e.user, org: e.org, project: e.project, sec: true, flags: `${e.guardrail}:${e.action === "skipped" ? "flag" : e.action}:in` })),
  { req: "az-1", hours: 2, filtered: "input" },
  { req: "az-2", hours: 3, filtered: "output" },
  { req: "az-3", hours: 4, filtered: "input" },
  ...Array.from({ length: 5 }, (_, i) => ({ req: `clean-${i}`, hours: 5 + i, sec: true })),
];
// the same request id twice (ev-4) must count once
const reqRows = requests.filter((r, i) => requests.findIndex((x) => x.req === r.req) === i);

const mine = (e: { org?: string }) => !e.org;
const inDays = (hours: number, days: number) => hours <= days * 24;
const reqCount = (days: number, action: string, scopeProject: boolean) => new Set(events.filter((e) => mine(e) && e.action === action && inDays(e.hours, days) && (!scopeProject || !e.project)).map((e) => e.req)).size;

async function signIn(page: Page, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}
async function cleanup() {
  for (const id of await listUserIds("security-events-owner-e2e@")) await deleteUserAndPersonalOrgs(id);
  if (orgId) for (const t of ["security_events", "requests"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id IN ('${orgId}','${OTHER_ORG}') SETTINGS mutations_sync = 2`).catch(() => {});
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const num = async (page: Page, id: string) => Number((await page.getByTestId(id).innerText()).replace(/,/g, ""));

test.describe.serial("security events page", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await cleanup();
    const uid = await ensureUser(OWNER);
    orgId = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
    projectId = (await insertRows("projects", { org_id: orgId, name: "Events project" }))[0].id as string;
    const evLines = events.map((e) => JSON.stringify({
      request_id: e.req, created_at: ago(e.hours), org_id: e.org ?? orgId, project_id: e.project ?? projectId, key_id: e.key ?? KEY_A, api: "chat", model: "gpt-x",
      guardrail: e.guardrail, source: "rules", label: e.label, action: e.action, stage: "in", count: e.count ?? 1, score: 1,
    }));
    await chExec("INSERT INTO gateway.security_events SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", evLines.join("\n"));
    // a second opinion (G18) is a note on a finding, not another finding: the page must not count it anywhere
    await chExec("INSERT INTO gateway.security_events SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [
      { request_id: "ev-1", label: "secret|llm_yes", action: "flag", guardrail: "secrets" }, { request_id: "ev-llm-only", label: "x|llm_yes", action: "flag", guardrail: "injection" },
    ].map((e) => JSON.stringify({ ...e, created_at: ago(2), org_id: orgId, project_id: projectId, key_id: KEY_A, api: "chat", model: "gpt-x", source: "llm", stage: "in", count: 1, score: 1 })).join("\n"));
    const rqLines = reqRows.map((r) => JSON.stringify({
      request_id: r.req, created_at: ago(r.hours), org_id: r.org ?? orgId, project_id: r.project ?? projectId, key_id: r.key ?? KEY_A, key_prefix: r.key === KEY_B ? "gw_live_bbbb" : "gw_live_aaaa",
      api: "chat", model_requested: "gpt-x", model: "gpt-x", provider: "azure-openai", status: 200, tags: r.user && r.user !== "bo" ? { user: r.user } : {}, end_user_id: r.user === "bo" ? "bo" : "", /* M5: "bo" arrives as the end user id, "ana" as the older user tag: both are shown */ guardrail_flags: r.flags ?? "", filtered: r.filtered ?? "", sec_model: r.sec ? 1 : 0,
    }));
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", rqLines.join("\n"));
    expect(Number(await chExec(`SELECT count() FROM gateway.security_events WHERE org_id = '${orgId}'`))).toBe(events.filter(mine).length + 2); // + the two second-opinion rows seeded above
  });
  test.afterAll(cleanup);

  test("every number matches what was seeded, for 7 days, 24 hours and 30 days", async ({ page }) => {
    await signIn(page);
    for (const days of [7, 1, 30] as const) {
      await page.goto(`/security/events?days=${days}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Security events");
      for (const [tile, action] of [["block", "block"], ["mask", "mask"], ["flag", "flag"], ["skipped", "skipped"]] as const) {
        expect(await num(page, `tile-${tile}-requests`), `${days} days, ${tile}`).toBe(reqCount(days, action, false));
      }
      // coverage: of the requests that needed a model check, how many had one that could not run
      const needed = reqRows.filter((r) => !r.org && r.sec && r.hours <= days * 24).length;
      const unchecked = new Set(events.filter((e) => mine(e) && e.label === "unavailable" && inDays(e.hours, days)).map((e) => e.req)).size;
      const pct = needed ? Math.round(((needed - unchecked) / needed) * 1000) / 10 : null;
      await expect(page.getByTestId("coverage")).toContainText(pct === null ? "No request in this time needed a model security check" : `The model checks ran for ${pct}% of the ${needed} requests that needed one; ${unchecked} could not be checked.`);
      const h = await page.getByTestId("headline").innerText();
      expect(h).toContain(`${reqCount(days, "block", false)} refused`);
    }
    // by kind (7 days): pii has 1 request changed and 3 watched (one from another project of the org); secrets 3 refused (ev-3 is 30 hours old)
    await page.goto("/security/events?days=7");
    const row = (g: string) => page.getByTestId(`type-${g}`).getByRole("cell");
    await expect(page.getByTestId("type-secrets")).toBeVisible();
    await expect(row("secrets")).toHaveText(["Secrets", "3", "0", "0", "0"]);
    await expect(row("pii")).toHaveText(["Personal data", "0", "1", "3", "0"]);
    await expect(row("injection")).toHaveText(["Prompt injection", "0", "0", "2", "0"]);
    await expect(row("topic")).toHaveText(["Your topic rules", "0", "0", "1", "0"]);
    await expect(row("harm")).toHaveText(["Harmful content", "0", "0", "0", "3"]); // ev-10 and the two "unavailable" ones
    // the old refusal appears only in 30 days
    await page.goto("/security/events?days=30");
    await expect(page.getByTestId("type-secrets")).toBeVisible();
    await expect(row("secrets")).toHaveText(["Secrets", "4", "0", "0", "0"]);
  });

  test("keys, people, the day table and the comparison with Azure", async ({ page }) => {
    await signIn(page);
    await page.goto("/security/events?days=7");
    const keys = page.getByTestId("keys-table").getByRole("row");
    // key B: ev-5..ev-10 and the other project's request (same organization) = 7 findings, nothing refused; key A: ev-1, ev-2, ev-3 (refused), ev-4 (3 findings) = 6 findings, 3 refused
    await expect(keys.nth(1)).toContainText("gw_live_bbbb…");
    await expect(keys.nth(1).getByRole("cell").nth(1)).toHaveText("7");
    await expect(keys.nth(1).getByRole("cell").nth(2)).toHaveText("0");
    await expect(keys.nth(2)).toContainText("gw_live_aaaa…");
    await expect(keys.nth(2).getByRole("cell").nth(1)).toHaveText("6");
    await expect(keys.nth(2).getByRole("cell").nth(2)).toHaveText("3");
    const users = page.getByTestId("users-table").getByRole("row");
    await expect(users.nth(1)).toContainText("ana");
    await expect(users.nth(1).getByRole("cell").nth(1)).toHaveText("5"); // ev-1, ev-2 and ev-4 (3 findings)
    await expect(users.nth(2)).toContainText("bo");
    // days table: today's refused requests equal the seed (the days table is for people who cannot see the chart)
    const todayRefused = new Set(events.filter((e) => mine(e) && e.action === "block" && day(e.hours) === day(0)).map((e) => e.req)).size;
    const todayRow = page.getByTestId("days-table").getByRole("row").filter({ hasText: day(0) });
    await expect(todayRow.getByRole("cell").nth(1)).toHaveText(String(todayRefused));
    // Azure: 2 blocked questions, 1 filtered answer; ours refused 2 (+ ev-3), watched/changed the rest; only ev flags overlap none
    expect(await num(page, "cmp-azure-input")).toBe(2);
    expect(await num(page, "cmp-azure-output")).toBe(1);
    const ours = reqRows.filter((r) => !r.org && !!r.flags);
    expect(await num(page, "cmp-ours-refused")).toBe(ours.filter((r) => r.flags!.includes(":block:") && r.hours <= 168).length);
    expect(await num(page, "cmp-ours-watched")).toBe(ours.filter((r) => !r.flags!.includes(":block:") && r.hours <= 168).length);
    expect(await num(page, "cmp-both")).toBe(0);
    expect(await num(page, "cmp-only-azure")).toBe(3);
  });

  test("this project only, and another organization never shows", async ({ page }) => {
    await signIn(page);
    await page.goto("/security/events?days=7&scope=project");
    // the other project's flagged pii request is left out; the other organization's refusal never counts anywhere
    expect(await num(page, "tile-flag-requests")).toBe(reqCount(7, "flag", true));
    await page.goto("/security/events?days=7");
    expect(await num(page, "tile-flag-requests")).toBe(reqCount(7, "flag", false));
    expect(await num(page, "tile-block-requests")).toBe(reqCount(7, "block", false)); // not +1 for the other organization
  });

  test("an empty time says so and points to the guardrails", async ({ page }) => {
    await chExec(`ALTER TABLE gateway.security_events DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`);
    await signIn(page);
    await page.goto("/security/events?days=7");
    await expect(page.getByTestId("headline")).toHaveText("Nothing was found in the last 7 days.");
    await expect(page.getByRole("link", { name: "choose guardrails" })).toBeVisible();
    await expect(page.getByTestId("compare")).toBeVisible();
  });

  for (const theme of ["light", "dark"] as const) {
    test(`fits a 390 px screen and passes axe in ${theme} mode`, async ({ page }) => {
      // refill what the empty-state test removed
      const evLines = events.filter(mine).map((e) => JSON.stringify({
        request_id: e.req, created_at: ago(e.hours), org_id: orgId, project_id: e.project ?? projectId, key_id: e.key ?? KEY_A, api: "chat", model: "gpt-x",
        guardrail: e.guardrail, source: "rules", label: e.label, action: e.action, stage: "in", count: e.count ?? 1, score: 1,
      }));
      if (Number(await chExec(`SELECT count() FROM gateway.security_events WHERE org_id = '${orgId}'`)) === 0) {
        await chExec("INSERT INTO gateway.security_events SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", evLines.join("\n"));
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page, theme);
      await page.goto("/security/events?days=30");
      await expect(page.getByTestId("type-secrets").first()).toBeVisible(); // the app keeps the previous page, hidden, for a moment after a navigation
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await axeSerious(page)).toEqual([]);
    });
  }
});
