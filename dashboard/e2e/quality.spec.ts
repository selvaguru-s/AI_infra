import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, insertRows, PASSWORD, patchRow, rows } from "./helpers";

// Module 3.10b: the Quality page (chart + table equal to the scores in ClickHouse), the monitors configuration, and the quality-drop
// alert rule in the Alerts page. Scores are written straight to gateway.quality_scores with numbers the test knows.
const OWNER = "dash-owner@gateway.local";
const ORG = "Quality UI e2e";
let orgId = "", projectId = "", otherProjectId = "";
const MON = crypto.randomUUID();
const DAY = 86_400_000;
const now = Date.now();
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

type Seed = { model: string; agent: string; ageDays: number; score: number | null };
const seeds: Seed[] = [];
const add = (model: string, agent: string, from: number, to: number, n: number, score: number | null) => {
  for (let i = 0; i < n; i++) seeds.push({ model, agent, ageDays: from + ((to - from) * (i + 0.5)) / n, score });
};
// gpt-5-mini: 0.90 in the 14 days before the last 14, then 0.80; 3 recent requests the judge could not score
add("gpt-5-mini", "support-bot", 14.5, 27.5, 40, 0.9);
add("gpt-5-mini", "support-bot", 0.5, 13.5, 40, 0.8);
add("gpt-5-mini", "support-bot", 1, 5, 3, null);
// claude-haiku-5-5: 0.70 before, 0.75 now; no agent
add("claude-haiku-5-5", "", 14.5, 27.5, 30, 0.7);
add("claude-haiku-5-5", "", 0.5, 13.5, 30, 0.75);
// only in the last 5 days: shows in the 7- and 14-day views only
add("gpt-5", "writer", 0.5, 4.5, 10, 0.95);

/** The page's numbers for a period of `days`, computed here from the seeds (the independent ground truth). */
function truth(by: "model" | "agent", days: number) {
  const key = (s: Seed) => (by === "model" ? s.model : s.agent || "(no agent)");
  const out = new Map<string, { n: number; sum: number; prevN: number; prevSum: number; unjudged: number }>();
  for (const s of seeds) {
    const recent = s.ageDays < days, prev = s.ageDays >= days && s.ageDays < days * 2;
    if (!recent && !prev) continue;
    const r = out.get(key(s)) ?? { n: 0, sum: 0, prevN: 0, prevSum: 0, unjudged: 0 };
    if (s.score === null) { if (recent) r.unjudged++; } else if (recent) { r.n++; r.sum += s.score; } else { r.prevN++; r.prevSum += s.score; }
    out.set(key(s), r);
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

test.describe.serial("quality", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) await chExec(`ALTER TABLE gateway.quality_scores DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an organization, two projects and seeded scores", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Quality project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as unknown[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    otherProjectId = (await insertRows("projects", { org_id: orgId, name: "Other project" }))[0].id as string;

    const line = (o: { org: string; project: string; req: string; at: Date; model: string; agent: string; score: number | null; scored?: Date; cost?: string; error?: string }) => JSON.stringify({
      monitor_id: MON, org_id: o.org, project_id: o.project, request_id: o.req, created_at: fmt(o.at), scored_at: fmt(o.scored ?? new Date(now)), model: o.model, agent: o.agent,
      score: o.score, judge_model: "gpt-5-mini", judge_cost_usd: o.cost ?? "0.00005000", error: o.error ?? "" });
    const body: string[] = seeds.map((s, i) => line({ org: orgId, project: projectId, req: `req_q${i}`, at: new Date(now - s.ageDays * DAY), model: s.model, agent: s.agent, score: s.score, error: s.score === null ? "judge reply was not usable" : "" }));
    // the same (monitor, request) written twice (5 requests, 2 days old): the NEWER row (0.80) counts, the older 0.0 must not
    for (let i = 0; i < 5; i++) body.push(line({ org: orgId, project: projectId, req: `req_dup${i}`, at: new Date(now - 2 * DAY), model: "gpt-5-mini", agent: "support-bot", score: 0.0, scored: new Date(now - 3_600_000) }));
    for (let i = 0; i < 5; i++) body.push(line({ org: orgId, project: projectId, req: `req_dup${i}`, at: new Date(now - 2 * DAY), model: "gpt-5-mini", agent: "support-bot", score: 0.8, scored: new Date(now) }));
    // another project of the same org, and another org: neither may appear
    for (let i = 0; i < 12; i++) body.push(line({ org: orgId, project: otherProjectId, req: `req_o${i}`, at: new Date(now - 2 * DAY), model: "other-project-model", agent: "", score: 0.1 }));
    for (let i = 0; i < 12; i++) body.push(line({ org: crypto.randomUUID(), project: crypto.randomUUID(), req: `req_x${i}`, at: new Date(now - 2 * DAY), model: "other-org-model", agent: "", score: 0.1 }));
    await chExec("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, scored_at, model, agent, score, judge_model, judge_cost_usd, error) SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", body.join("\n"));
  });

  test("the table equals the scores in ClickHouse, for each period and grouping", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Quality" }).click();
    await expect(page.getByRole("heading", { name: "Quality", level: 1 })).toBeVisible();
    await expect(page.getByRole("img", { name: /Average judge score per day by model/ })).toBeVisible();
    for (const [by, days] of [["model", 14], ["model", 7], ["model", 30], ["agent", 14]] as const) {
      await page.goto(`/quality?range=${days}&by=${by}`);
      await expect(page.getByRole("table", { name: `Quality by ${by}` })).toBeVisible();
      const t = truth(by, days);
      // the 5 duplicated requests (2 days old) count once each, with their NEWER score 0.80, in every period
      { const g = t.get(by === "model" ? "gpt-5-mini" : "support-bot")!; g.n += 5; g.sum += 5 * 0.8; }
      const rowsOnPage = await page.getByTestId("quality-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-key")));
      expect([...rowsOnPage].sort()).toEqual([...t.keys()].sort()); // other project's and other org's models never appear
      for (const [key, v] of t) {
        const row = page.locator(`[data-testid="quality-row"][data-key="${key}"]`);
        await expect(row, `${by} ${days}d ${key}`).toHaveAttribute("data-n", String(v.n));
        const avg = v.n ? v.sum / v.n : null, prev = v.prevN ? v.prevSum / v.prevN : null;
        if (avg !== null) expect(Number(await row.getAttribute("data-avg"))).toBeCloseTo(avg, 5); else await expect(row).toHaveAttribute("data-avg", "");
        await expect(row).toHaveAttribute("data-prev-n", String(v.prevN));
        if (prev !== null) expect(Number(await row.getAttribute("data-prev-avg"))).toBeCloseTo(prev, 5); else await expect(row).toHaveAttribute("data-prev-avg", "");
        if (avg !== null && prev !== null) expect(Number(await row.getAttribute("data-change"))).toBeCloseTo(avg - prev, 5); else await expect(row).toHaveAttribute("data-change", "");
        await expect(row).toHaveAttribute("data-unjudged", String(v.unjudged));
      }
    }
    // spot check in words: gpt-5-mini fell from 0.90 to about 0.80 over 14 days
    await page.goto("/quality?range=14&by=model");
    const mini = page.locator('[data-testid="quality-row"][data-key="gpt-5-mini"]');
    expect(Number(await mini.getAttribute("data-change"))).toBeLessThan(-0.05);
    await expect(mini).toContainText("-0.1");
    // the judging cost counts each judged request once (duplicates are one request)
    const costGround = Number(await chExec(`SELECT toString(sum(c)) FROM (SELECT request_id, max(judge_cost_usd) c FROM gateway.quality_scores WHERE org_id = '${orgId}' AND project_id = '${projectId}' AND model = 'gpt-5-mini' AND created_at >= now() - INTERVAL 14 DAY GROUP BY monitor_id, request_id)`));
    expect(Number(await mini.getAttribute("data-cost"))).toBeCloseTo(costGround, 7);
  });

  test("monitors: stored-bodies notice, validation, create, edit, pause, resume, status, the limit of 5, delete", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/quality");
    await expect(page.getByTestId("bodies-notice")).toBeVisible();
    await expect(page.getByText("No monitors yet")).toBeVisible();
    expect(await patchRow(`orgs?id=eq.${orgId}`, { store_bodies: true })).toBeLessThan(300);
    await page.reload();
    await expect(page.getByTestId("bodies-notice")).toHaveCount(0);

    await page.getByRole("button", { name: "Add monitor" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Support answers");
    await page.getByLabel("Share of requests to check (%)").fill("0");
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "between 0.01% and 100%" })).toBeVisible();
    await page.getByLabel("Share of requests to check (%)").fill("2.5");
    await page.getByLabel("Daily budget for judging (USD)").fill("0.75");
    await page.getByLabel("Only this agent").fill("support-bot");
    await page.getByLabel("Only this tag").fill("nokey");
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "key=value" })).toBeVisible();
    await page.getByLabel("Only this tag").fill("team=support");
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByText(/Monitor created/)).toBeVisible();
    const row = page.locator('[data-testid="monitor-row"][data-name="Support answers"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText("2.5% of requests");
    await expect(row).toContainText("agent support-bot, tag team=support");
    await expect(row).toContainText("of $0.7500");
    const [m] = (await rows(`quality_monitors?project_id=eq.${projectId}&select=id,sample_rate,agent,tag,model,daily_budget_usd,rubric_kind,judge_model,enabled,status,scan_cursor,created_at`)) as { id: string; sample_rate: number; agent: string; tag: string; model: string | null; daily_budget_usd: number; rubric_kind: string; judge_model: string; enabled: boolean; status: string; scan_cursor: string; created_at: string }[];
    expect(m).toMatchObject({ sample_rate: 0.025, agent: "support-bot", tag: "team=support", model: null, rubric_kind: "correctness", judge_model: "gpt-5-mini", enabled: true });
    expect(Number(m.daily_budget_usd)).toBeCloseTo(0.75, 4);
    expect(Math.abs(new Date(m.scan_cursor).getTime() - new Date(m.created_at).getTime())).toBeLessThan(5000); // it starts now: no back-fill

    // edit
    await row.getByRole("button", { name: "Edit Support answers" }).click();
    await page.getByLabel("Share of requests to check (%)").fill("10");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Monitor saved.")).toBeVisible();
    await expect(row).toContainText("10% of requests");
    expect(((await rows(`quality_monitors?id=eq.${m.id}&select=sample_rate`)) as { sample_rate: number }[])[0].sample_rate).toBe(0.1);

    // pause and resume
    await row.getByRole("button", { name: "Pause Support answers" }).click();
    await expect(page.getByText("Monitor paused.")).toBeVisible();
    await expect(row).toHaveAttribute("data-enabled", "false");
    await expect(row).toContainText("Paused by you");
    await row.getByRole("button", { name: "Resume Support answers" }).click();
    await expect(page.getByText("Monitor resumed.")).toBeVisible();
    await expect(row).toHaveAttribute("data-enabled", "true");

    // what the worker reports is shown in plain words
    await patchRow(`quality_monitors?id=eq.${m.id}`, { status: "paused_budget", status_note: "The daily budget of $0.7500 is used up. Judging resumes tomorrow (UTC)." });
    await page.reload();
    await expect(row).toContainText("Daily budget used up");
    await expect(row).toContainText("resumes tomorrow");
    await patchRow(`quality_monitors?id=eq.${m.id}`, { status: "no_bodies", status_note: "Turn on storing." });
    await page.reload();
    await expect(row).toContainText("Needs stored prompts");

    // the limit: 5 per project
    await insertRows("quality_monitors", Array.from({ length: 4 }, (_, i) => ({ org_id: orgId, project_id: projectId, name: `extra ${i}`, rubric_text: "Judge whether the answer is correct." })));
    await page.reload();
    await page.getByRole("button", { name: "Add monitor" }).click();
    await page.getByLabel("Name", { exact: true }).fill("one too many");
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "at most 5 monitors" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();

    // delete
    await row.getByRole("button", { name: "Delete Support answers" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete monitor" }).click();
    await expect(page.getByText(/Monitor deleted/)).toBeVisible();
    await expect(row).toHaveCount(0);
    expect(await rows(`quality_monitors?id=eq.${m.id}&select=id`)).toHaveLength(0);
  });

  test("the Alerts page can create a quality-drop rule", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/alerts");
    await page.getByRole("tab", { name: "Rules" }).click();
    await page.getByRole("button", { name: "New rule" }).click();
    await page.getByRole("dialog").getByLabel("Name").fill("Quality fell");
    await page.getByRole("dialog").getByRole("combobox", { name: /Rule type/ }).click();
    await page.getByRole("option", { name: "Quality drop" }).click();
    await page.getByRole("dialog").getByLabel("Alert when the average score falls by more than (0 to 1)").fill("5");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("Score drop must be a number between 0.01 and 1");
    await page.getByRole("dialog").getByLabel("Alert when the average score falls by more than (0 to 1)").fill("0.05");
    await page.getByRole("dialog").getByLabel("Only with at least this many scores in each period").fill("30");
    await page.getByRole("dialog").getByLabel("Only this model (optional)").fill("gpt-5-mini");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByText("average judge score down by more than 0.05")).toBeVisible();
    const [r] = (await rows(`alert_rules?org_id=eq.${orgId}&name=eq.Quality%20fell&select=type,params`)) as { type: string; params: Record<string, unknown> }[];
    expect(r.type).toBe("quality_drop");
    expect(r.params).toEqual({ model: "gpt-5-mini", drop: 0.05, window_days: 7, min_scores: 30 });
  });
});
