import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";

// Phase 4 G16: the review queue. ClickHouse holds known findings; the owner marks them correct or a false alarm, reports a miss, and the labels land in the
// database with the gateway's own score (read again on the server), never request text. Another organization's findings never show.
const OWNER = "security-review-owner-e2e@gateway.local";
const OTHER_ORG = "00000000-0000-0000-0000-00000000f2f2";
let orgId = "";
let projectId = "";
const now = Date.now();
const ago = (m: number) => new Date(now - m * 60_000).toISOString().replace("T", " ").replace("Z", "");

type Ev = { req: string; mins: number; guardrail: string; label: string; action: string; source: string; score: number; stage?: string; org?: string };
const events: Ev[] = [
  { req: "rv-1", mins: 5, guardrail: "injection", label: "injection.user", action: "block", source: "model", score: 0.97 },
  { req: "rv-2", mins: 6, guardrail: "injection", label: "injection.tool_result", action: "flag", source: "model", score: 0.91 },
  { req: "rv-3", mins: 7, guardrail: "pii", label: "email", action: "mask", source: "rules", score: 1 },
  { req: "rv-4", mins: 8, guardrail: "secrets", label: "secret", action: "block", source: "rules", score: 1, stage: "out" },
  { req: "rv-5", mins: 9, guardrail: "harm", label: "toxic", action: "skipped", source: "model", score: 0 }, // could not be checked: not a finding to review
  { req: "rv-6", mins: 4, guardrail: "injection", label: "injection.user|llm_yes", action: "flag", source: "llm", score: 1 }, // a second opinion (G18)
  { req: "rv-7", mins: 4, guardrail: "harm", label: "threat|llm_no", action: "flag", source: "llm", score: 0 },
  { req: "rv-other", mins: 5, guardrail: "pii", label: "email", action: "flag", source: "rules", score: 1, org: OTHER_ORG },
];
// M6: the gateway fingerprints the text behind a model finding (injection, harm); only these two findings have one here
const HASHES: Record<string, string> = { "rv-2": "22".repeat(16), "rv-7": "77".repeat(16) };
const mine = events.filter((e) => !e.org && e.action !== "skipped");

async function signIn(page: Page, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}
async function cleanup() {
  for (const id of await listUserIds("security-review-owner-e2e@")) await deleteUserAndPersonalOrgs(id);
  if (orgId) for (const t of ["security_events", "requests"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id IN ('${orgId}','${OTHER_ORG}') SETTINGS mutations_sync = 2`).catch(() => {});
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const labels = () => rows(`security_labels?org_id=eq.${orgId}&select=id,request_id,guardrail,finding,source,stage,action,score,verdict,note,project_id&order=created_at`) as Promise<Record<string, unknown>[]>;
const rowFor = (page: Page, req: string) => page.getByTestId("finding").filter({ hasText: req });

test.describe.serial("review findings page", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await cleanup();
    const uid = await ensureUser(OWNER);
    orgId = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
    projectId = (await insertRows("projects", { org_id: orgId, name: "Review project" }))[0].id as string;
    const evLines = events.map((e) => JSON.stringify({ request_id: e.req, created_at: ago(e.mins), org_id: e.org ?? orgId, project_id: projectId, key_id: "k1", api: "chat", model: "gpt-x", guardrail: e.guardrail, source: e.source, label: e.label, action: e.action, stage: e.stage ?? "in", count: 1, score: e.score, chunk_hash: HASHES[e.req] ?? "" }));
    await chExec("INSERT INTO gateway.security_events SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", evLines.join("\n"));
    const rq = ["rv-miss", "rv-other-miss"].map((id) => JSON.stringify({ request_id: id, created_at: ago(20), org_id: id === "rv-miss" ? orgId : OTHER_ORG, project_id: projectId, key_id: "00000000-0000-0000-0000-0000000000c3", key_prefix: "gw_live_xxxx", api: "chat", model: "gpt-x", status: 200 }));
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", rq.join("\n"));
  });
  test.afterAll(cleanup);

  test("the list shows this organization's findings only, and not the ones that could not be checked", async ({ page }) => {
    await signIn(page);
    await page.goto("/security/review");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Review findings");
    await expect(page.getByTestId("finding")).toHaveCount(mine.length);
    await expect(page.getByTestId("findings-table")).not.toContainText("rv-other");
    await expect(page.getByTestId("findings-table")).not.toContainText("rv-5");
    await expect(rowFor(page, "rv-1")).toContainText("Prompt injection");
    await expect(rowFor(page, "rv-1")).toContainText("0.97"); // a model finding shows its score
    await expect(rowFor(page, "rv-3")).toContainText("—"); // a rule finding has none
    await expect(rowFor(page, "rv-4")).toContainText("answer");
    await expect(page.getByTestId("label-counts")).toContainText("0 correct, 0 false alarms, 0 missed");
    // a second opinion is shown beside the finding in plain words, with no score of its own
    await expect(rowFor(page, "rv-6").getByTestId("opinion")).toHaveText("Second opinion: looks like a real finding");
    await expect(rowFor(page, "rv-6")).toContainText("injection.user");
    await expect(rowFor(page, "rv-6")).not.toContainText("llm_yes");
    await expect(rowFor(page, "rv-7").getByTestId("opinion")).toHaveText("Second opinion: probably fine");
    await page.goto("/security/review?guardrail=pii");
    await expect(page.getByTestId("finding")).toHaveCount(1);
  });

  test("mark correct, mark a false alarm, undo: the label is stored with the gateway's score and no text", async ({ page }) => {
    await signIn(page);
    await page.goto("/security/review");
    await rowFor(page, "rv-1").getByRole("button", { name: /as correct/ }).click();
    await expect(rowFor(page, "rv-1").getByTestId("verdict")).toHaveText("Correct");
    await rowFor(page, "rv-3").getByRole("button", { name: /as a false alarm/ }).click();
    await expect(rowFor(page, "rv-3").getByTestId("verdict")).toHaveText("False alarm");
    await expect(page.getByTestId("label-counts")).toContainText("1 correct, 1 false alarm, 0 missed");
    const l = await labels();
    expect(l).toHaveLength(2);
    const l1 = l.find((x) => x.request_id === "rv-1")!;
    expect(l1).toMatchObject({ guardrail: "injection", finding: "injection.user", source: "model", stage: "in", action: "block", verdict: "confirmed", project_id: projectId });
    expect(Number(l1.score)).toBeCloseTo(0.97, 2); // read again from ClickHouse on the server
    expect(l.find((x) => x.request_id === "rv-3")).toMatchObject({ source: "rules", verdict: "false_positive", score: null });
    expect(Object.keys(l1).some((k) => /body|text|prompt|content/.test(k))).toBe(false);
    // reviewed findings stay in the list for this visit (so a misclick can be taken back), are hidden after a reload, and come back with the box unticked
    await page.reload();
    await expect(page.getByTestId("finding")).toHaveCount(mine.length - 2);
    await page.getByLabel("Only findings I have not reviewed").uncheck();
    await expect(page.getByTestId("finding")).toHaveCount(mine.length);
    await expect(rowFor(page, "rv-1").getByTestId("verdict")).toHaveText("Correct");
    await rowFor(page, "rv-1").getByRole("button", { name: /Take back the verdict/ }).click();
    await expect(rowFor(page, "rv-1").getByRole("button", { name: /as correct/ })).toBeVisible();
    expect((await labels()).map((x) => x.request_id)).toEqual(["rv-3"]);
  });

  test("a miss: an unknown or foreign request is refused inside the card; a real one is stored", async ({ page }) => {
    await signIn(page);
    await page.goto("/security/review");
    const card = page.getByTestId("missed");
    await card.getByLabel("Request id").fill("nope");
    await card.getByRole("button", { name: "Report as missed" }).click();
    await expect(card.getByText("We could not find that request")).toBeVisible();
    await card.getByLabel("Request id").fill("rv-other-miss");
    await card.getByRole("button", { name: "Report as missed" }).click();
    await expect(card.getByText("We could not find that request")).toBeVisible(); // another organization's request id is never accepted
    await card.getByLabel("Request id").fill("rv-miss");
    await card.getByLabel("Note (optional, no personal data)").fill("a key slipped through");
    await card.getByRole("button", { name: "Report as missed" }).click();
    await expect(card.getByTestId("missed-list")).toContainText("rv-miss");
    const miss = (await labels()).find((x) => x.request_id === "rv-miss")!;
    expect(miss).toMatchObject({ verdict: "false_negative", guardrail: "secrets", finding: "", score: null, note: "a key slipped through", project_id: projectId });
    await page.reload();
    await expect(page.getByTestId("label-counts")).toContainText("1 missed");
    await page.getByTestId("missed").getByRole("button", { name: "Remove the report for rv-miss" }).click();
    await expect.poll(async () => (await labels()).some((x) => x.request_id === "rv-miss")).toBe(false);
  });

  test("never flag this again: only model findings with a fingerprint offer it; the choice is stored as a fingerprint, listed, and can be taken back", async ({ page }) => {
    const sup = () => rows(`security_suppressions?org_id=eq.${orgId}&select=id,project_id,guardrail,label,chunk_hash,expires_at,note&order=created_at`) as Promise<Record<string, unknown>[]>;
    await signIn(page);
    await page.goto("/security/review");
    await expect(page.getByTestId("silenced-empty")).toBeVisible();
    await expect(rowFor(page, "rv-3").getByRole("button", { name: /Never flag/ })).toHaveCount(0); // personal data: not a model-chunk finding
    await expect(rowFor(page, "rv-6").getByRole("button", { name: /Never flag/ })).toHaveCount(0); // a second opinion has no fingerprint
    await expect(rowFor(page, "rv-4").getByRole("button", { name: /Never flag/ })).toHaveCount(0);
    await rowFor(page, "rv-2").getByRole("button", { name: /Never flag this again:/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Never flag this again" }).click();
    await expect(page.getByTestId("silenced-row")).toHaveCount(1);
    let list = await sup();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ project_id: projectId, guardrail: "injection", label: "injection.tool_result", chunk_hash: "22".repeat(16), expires_at: null }); // the fingerprint comes from ClickHouse, never from the page
    expect(Object.keys(list[0]).some((k) => /body|text|prompt|content/.test(k))).toBe(false);
    // a second one for the whole organization, for 30 days; the dialog explains a failure inside itself
    await rowFor(page, "rv-7").getByRole("button", { name: /Never flag this again:/ }).click();
    await page.getByRole("dialog").getByRole("combobox", { name: "Where" }).click();
    await page.getByRole("option", { name: "Every project of the organization" }).click();
    await page.getByRole("dialog").getByRole("combobox", { name: "For how long" }).click();
    await page.getByRole("option", { name: "30 days" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Never flag this again" }).click();
    await expect(page.getByTestId("silenced-row")).toHaveCount(2);
    list = await sup();
    const org = list.find((x) => x.guardrail === "harm")!;
    expect(org.project_id).toBeNull();
    expect(new Date(org.expires_at as string).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    // the policy the gateway reads carries the list, but this page's session has no salt
    await page.reload();
    await expect(page.getByTestId("silenced-row")).toHaveCount(2);
    // take one back
    await page.getByTestId("silenced-row").filter({ hasText: "One project" }).getByRole("button", { name: /Flag again:/ }).click();
    await expect(page.getByTestId("silenced-row")).toHaveCount(1);
    expect(await sup()).toHaveLength(1);
    await rows(`security_suppressions?org_id=eq.${orgId}&select=id`); // still readable by the service role
  });

  test("a suggested threshold appears once there are enough labels of each kind, and never lowers anything", async ({ page }) => {
    const tp = [0.91, 0.93, 0.95, 0.96, 0.97, 0.98];
    const fp = [0.5, 0.6, 0.7, 0.9, 0.92, 0.95];
    const mk = (v: string, s: number, i: number) => ({ org_id: orgId, request_id: `seed-${v}-${i}`, guardrail: "injection", finding: "injection.user", source: "model", stage: "in", action: "flag", score: s, verdict: v });
    await signIn(page);
    await page.goto("/security/review");
    await expect(page.getByTestId("suggestion-injection")).toContainText("Needs at least 5 findings marked correct");
    await insertRows("security_labels", [...tp.map((s, i) => mk("confirmed", s, i)), ...fp.map((s, i) => mk("false_positive", s, i))]);
    await page.reload();
    await expect(page.getByTestId("suggestion-injection")).toContainText("A threshold of 0.93 would have stopped 5 of 6 false alarms and kept 5 of 6 correct findings.");
    await expect(page.getByTestId("suggestion-harm")).toContainText("Needs at least 5");
  });

  for (const theme of ["light", "dark"] as const) {
    test(`fits a 390 px screen and passes axe in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page, theme);
      await page.goto("/security/review");
      await expect(page.getByTestId("findings-table").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await axeSerious(page)).toEqual([]);
    });
  }
});
