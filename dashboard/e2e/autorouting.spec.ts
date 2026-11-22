import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteOrgsNamed, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Module 3.13c: the agent editor's automatic mode and limits, the Auto routing page and the tester's candidate table.
// Module 3.14a: the agent editor's "cheaper model first" setting and the cascade summary on the Auto routing page.
// The routing page is checked against request rows with known routing JSON; every figure expected here is computed from those seeds.
const OWNER = "dash-owner@gateway.local";
const ORG = "Auto routing UI e2e";
let orgId = "", projectId = "", otherProjectId = "";
const HOUR = 3_600_000;
const now = Date.now();
const fmt = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");

type Cand = [model: string, score: number, quality: number, source: "tenant" | "baseline", samples: number, cost: number, p95?: number];
const decision = (o: { task: string; goal: string; chosen: string; sticky?: boolean; cands: Cand[]; dropped?: [string, string][]; floor?: number }) => JSON.stringify({
  task: o.task, task_source: "rule", difficulty: 2, goal: o.goal, floor: o.floor ?? 0.85, chosen: o.chosen, sticky: o.sticky ?? false, session: o.sticky ? "header" : "conversation",
  prompt_tokens: 40, expected_output_tokens: 100, took_ms: 2,
  ranked: o.cands.map(([model, score, quality, source, samples, cost, p95]) => ({ model, score, quality, quality_source: source, samples, est_cost_usd: cost, ...(p95 ? { p95_ms: p95 } : {}) })),
  dropped: (o.dropped ?? []).map(([Model, Reason]) => ({ Model, Reason })),
});

type Seed = { id: string; hoursAgo: number; project?: "main" | "other"; mode?: string; agent?: string; served: string; status?: number; routing: string };
const A: Cand[] = [["gpt-5-mini", 0.45, 0.92, "tenant", 60, 0.0003, 850], ["gpt-5-nano", 0.2, 0.9, "baseline", 0, 0.00005], ["gpt-5", -0.3, 0.95, "baseline", 0, 0.004, 2100]];
const SEEDS: Seed[] = [
  { id: "req_rt0001", hoursAgo: 1, agent: "auto-bot", served: "gpt-5-mini", routing: decision({ task: "extraction", goal: "cost", chosen: "gpt-5-mini", cands: A, dropped: [["deepseek-v3.2", "no vision support"], ["o3", "output price $40 per 1M is above the cap of $15"]] }) },
  { id: "req_rt0002", hoursAgo: 2, agent: "auto-bot", served: "gpt-5-mini", routing: decision({ task: "extraction", goal: "cost", chosen: "gpt-5-mini", sticky: true, cands: A }) },
  { id: "req_rt0003", hoursAgo: 3, served: "gpt-5-nano", routing: decision({ task: "qa", goal: "balanced", chosen: "gpt-5", cands: A }) }, // gpt-5 failed: the next model answered
  { id: "req_rt0004", hoursAgo: 4, served: "gpt-5-nano", status: 500, routing: decision({ task: "code", goal: "quality", chosen: "gpt-5-nano", cands: A.slice(1) }) },
  { id: "req_rt0005", hoursAgo: 5, mode: "specific", served: "gpt-5-mini", routing: "" }, // not an auto request
  { id: "req_rt0006", hoursAgo: 6, project: "other", served: "gpt-5", routing: decision({ task: "qa", goal: "quality", chosen: "gpt-5", cands: A }) }, // another project
  { id: "req_rt0007", hoursAgo: 24 * 40, served: "gpt-5", routing: decision({ task: "qa", goal: "quality", chosen: "gpt-5", cands: A }) }, // older than any period offered
  { id: "req_rt0008", hoursAgo: 40, served: "gpt-5-mini", routing: decision({ task: "general", goal: "balanced", chosen: "gpt-5-mini", cands: A }) }, // inside 7 days, outside 24 hours
  { id: "req_rt0009", hoursAgo: 7, served: "gpt-5-mini", routing: "not json at all" }, // a damaged record: shown without details, never a crash
];
const inWindow = (hours: number) => SEEDS.filter((s) => (s.mode ?? "auto") === "auto" && s.project !== "other" && s.routing !== "" && s.hoursAgo <= hours);

// cascade records (module 3.14a): requests of an agent that tries a cheap model first; every figure on the page is computed from these
const cstep = (role: "cheap" | "strong", outcome: string, cost: number, check?: string) => ({ model: role === "cheap" ? "gpt-5-nano" : "gpt-5", role, outcome, ...(check ? { check, reason: check } : {}), cost_usd: cost, tokens: 15, latency_ms: 5 });
const crec = (escalated: boolean, steps: object[]) => JSON.stringify({ cheap: "gpt-5-nano", strong: "gpt-5", escalated, steps });
type CSeed = { id: string; hoursAgo: number; project?: "other"; cascade: string };
const CSEEDS: CSeed[] = [
  { id: "req_cs0001", hoursAgo: 1, cascade: crec(false, [cstep("cheap", "accepted", 0.00001)]) },
  { id: "req_cs0002", hoursAgo: 2, cascade: crec(false, [cstep("cheap", "accepted", 0.00001)]) },
  { id: "req_cs0003", hoursAgo: 3, cascade: crec(true, [cstep("cheap", "rejected", 0.00002, "refusal"), cstep("strong", "ok", 0.00007)]) },
  { id: "req_cs0004", hoursAgo: 4, cascade: crec(true, [cstep("cheap", "rejected", 0.00003, "empty"), cstep("strong", "ok", 0.00007)]) },
  { id: "req_cs0005", hoursAgo: 5, cascade: crec(true, [cstep("cheap", "error", 0), cstep("strong", "ok", 0.00007)]) },
  { id: "req_cs0006", hoursAgo: 6, project: "other", cascade: crec(true, [cstep("cheap", "rejected", 0.5, "json"), cstep("strong", "ok", 0.1)]) }, // another project
  { id: "req_cs0007", hoursAgo: 24 * 40, cascade: crec(true, [cstep("cheap", "rejected", 0.5, "json"), cstep("strong", "ok", 0.1)]) }, // older than any period
  { id: "req_cs0008", hoursAgo: 7, cascade: "not json at all" }, // damaged: counted as a request, left out of every figure
  { id: "req_cs0009", hoursAgo: 40, cascade: crec(false, [cstep("cheap", "accepted", 0.00001)]) }, // inside 7 days, outside 24 hours
];
const cInWindow = (hours: number) => CSEEDS.filter((s) => s.project !== "other" && s.hoursAgo <= hours);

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

async function pick(page: Page, label: string | RegExp, option: string | RegExp, exact = false) {
  await page.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option, exact: exact && typeof option === "string" }).click();
}

test.describe.serial("auto routing UI", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => {
    await deleteOrgsNamed(ORG);
    if (orgId) for (const t of ["requests", "request_bodies", "requests_hourly", "requests_hourly_by_tag"]) await chExec(`ALTER TABLE gateway.${t} DELETE WHERE org_id = '${orgId}' SETTINGS mutations_sync = 2`).catch(() => {});
  });

  test("setup: an organization, two projects and routed requests", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    await page.getByLabel("Name").fill("Routing project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText("Project created and selected.")).toBeVisible();
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    await expect.poll(async () => ((await rows(`projects?org_id=eq.${orgId}&select=id`)) as unknown[]).length, { timeout: 15_000 }).toBeGreaterThan(0);
    projectId = ((await rows(`projects?org_id=eq.${orgId}&select=id`))[0] as { id: string }).id;
    otherProjectId = (await insertRows("projects", { org_id: orgId, name: "Other project" }))[0].id as string;
    const lines = SEEDS.map((s) => JSON.stringify({
      request_id: s.id, created_at: fmt(new Date(now - s.hoursAgo * HOUR)), org_id: orgId, project_id: s.project === "other" ? otherProjectId : projectId, key_id: "00000000-0000-0000-0000-00000000cafe",
      key_prefix: "gw_live_rt01", api: "chat", model_requested: "auto", model: s.served, provider: "openai", credential_source: "platform", status: s.status ?? 200, prompt_tokens: 40, completion_tokens: 10,
      cost_usd: "0.00010000", latency_ms: 120, attempts: 1, cache: "miss", tags: {}, source: "app", agent: s.agent ?? "", selection_mode: s.mode ?? "auto", routing: s.routing }));
    const clines = CSEEDS.map((s) => JSON.stringify({
      request_id: s.id, created_at: fmt(new Date(now - s.hoursAgo * HOUR)), org_id: orgId, project_id: s.project === "other" ? otherProjectId : projectId, key_id: "00000000-0000-0000-0000-00000000cafe",
      key_prefix: "gw_live_rt01", api: "chat", model_requested: "gpt-5", model: "gpt-5-nano", provider: "openai", credential_source: "platform", status: 200, prompt_tokens: 40, completion_tokens: 10,
      cost_usd: "0.00010000", latency_ms: 120, attempts: 1, cache: "miss", tags: {}, source: "app", agent: "cheap-first", selection_mode: "specific", routing: "", cascade: s.cascade }));
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [...lines, ...clines].join("\n"));
  });

  test("the routing page equals the request log, for each period", async ({ page }) => {
    await signInToOrg(page);
    for (const [days, hours] of [[7, 7 * 24], [1, 24]] as const) {
      await page.goto(`/routing?days=${days}`);
      await expect(page.getByRole("heading", { name: "Auto routing", level: 1 })).toBeVisible();
      const want = inWindow(hours);
      const shown = await page.getByTestId("routing-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-request")));
      expect(shown, `${days} day(s)`).toEqual(want.sort((a, b) => a.hoursAgo - b.hoursAgo).map((s) => s.id)); // newest first; the other project, the specific-mode and the old rows are absent
      await expect(page.getByTestId("routing-total")).toHaveAttribute("data-value", String(want.length));
      const valid = want.filter((s) => s.routing.startsWith("{"));
      await expect(page.getByTestId("routing-sticky")).toHaveAttribute("data-value", String(valid.filter((s) => JSON.parse(s.routing).sticky).length));
      await expect(page.getByTestId("routing-failovers")).toHaveAttribute("data-value", String(valid.filter((s) => s.served !== JSON.parse(s.routing).chosen).length));
      const counts = new Map<string, number>();
      for (const s of want) { const m = s.routing.startsWith("{") ? JSON.parse(s.routing).chosen : s.served; counts.set(m, (counts.get(m) ?? 0) + 1); }
      for (const [m, n] of counts) await expect(page.locator(`[data-testid="routing-model-count"][data-model="${m}"]`)).toHaveAttribute("data-requests", String(n));
    }
    await page.goto("/routing?days=7");
    const failover = page.locator('[data-testid="routing-row"][data-request="req_rt0003"]');
    await expect(failover).toContainText("Next model");
    await expect(failover).toHaveAttribute("data-chosen", "gpt-5");
    await expect(failover).toHaveAttribute("data-served", "gpt-5-nano");
    await expect(page.locator('[data-testid="routing-row"][data-request="req_rt0002"]')).toContainText("Same session");
    await expect(page.locator('[data-testid="routing-row"][data-request="req_rt0004"]')).toContainText("500");
    // a damaged record has no details and no crash
    const damaged = page.locator('[data-testid="routing-row"][data-request="req_rt0009"]');
    await expect(damaged.getByRole("button", { name: /Details/ })).toBeDisabled();
  });

  test("a row opens every candidate's score and why the others were left out", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/routing?days=7");
    await page.getByRole("button", { name: "Details of request req_rt0001" }).click();
    const dlg = page.getByRole("dialog");
    await expect(dlg.getByTestId("routing-summary")).toContainText("Extraction");
    await expect(dlg.getByTestId("routing-summary")).toContainText("goal cost");
    await expect(dlg.getByTestId("routing-summary")).toContainText("quality floor 0.85");
    await expect(dlg.getByTestId("routing-why")).toContainText("gpt-5-mini scored highest (gpt-5-mini 0.45, next gpt-5-nano 0.20)");
    const cands = dlg.getByTestId("routing-candidate");
    await expect(cands).toHaveCount(3);
    const order = await cands.evaluateAll((els) => els.map((e) => [e.getAttribute("data-model"), e.getAttribute("data-score"), e.getAttribute("data-chosen")]));
    expect(order).toEqual([["gpt-5-mini", "0.45", "true"], ["gpt-5-nano", "0.2", "false"], ["gpt-5", "-0.3", "false"]]);
    await expect(cands.first()).toContainText("your data (60)");
    await expect(cands.first()).toContainText("850 ms");
    await expect(cands.nth(1)).toContainText("our baseline");
    await expect(dlg.getByTestId("routing-dropped")).toContainText("deepseek-v3.2: no vision support");
    await expect(dlg.getByTestId("routing-dropped")).toContainText("o3: output price $40 per 1M is above the cap of $15");
    await page.keyboard.press("Escape");
    // the failover row explains itself
    await page.getByRole("button", { name: "Details of request req_rt0003" }).click();
    await expect(page.getByRole("dialog").getByRole("note")).toContainText("chose gpt-5, but it failed, so gpt-5-nano answered");
  });

  test("an agent can be automatic with limits; they are stored, shown, validated and cleared", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Agents" }).click();
    await page.getByRole("button", { name: "New agent" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name", { exact: true }).fill("auto-bot");
    await pick(page, "This agent uses", /Automatic/);
    await expect(dlg.getByText("Automatic choice")).toBeVisible();
    await pick(page, "Goal", /Quality/);
    await dlg.getByLabel("Max output price").fill("15");
    await dlg.getByLabel("Max latency").fill("2500");
    await dlg.getByRole("button", { name: /Only choose among these models/ }).click();
    await page.getByRole("option", { name: "gpt-5-mini", exact: true }).click();
    await page.getByRole("option", { name: "gpt-5", exact: true }).click();
    await page.keyboard.press("Escape");
    // a bad limit is explained and nothing is saved
    await dlg.getByLabel("Max input price").fill("0");
    await dlg.getByRole("button", { name: "Create agent" }).click();
    await expect(dlg.getByRole("alert")).toContainText("Max input price");
    expect(await rows(`model_profiles?org_id=eq.${orgId}&select=id`)).toHaveLength(0);
    await dlg.getByLabel("Max input price").fill("");
    await dlg.getByRole("button", { name: "Create agent" }).click();
    await expect(page.getByText("Agent created.")).toBeVisible();
    const stored = (await rows(`model_profiles?org_id=eq.${orgId}&name=eq.auto-bot&select=mode,goal,limits`))[0] as { mode: string; goal: string; limits: { allowed_models: string[] } };
    expect(stored.mode).toBe("auto");
    expect(stored.goal).toBe("quality");
    expect({ ...stored.limits, allowed_models: [...stored.limits.allowed_models].sort() }).toEqual({ max_output_price: 15, max_latency_ms: 2500, allowed_models: ["gpt-5", "gpt-5-mini"] });
    const row = page.locator('[data-testid="agent-row"][data-agent="auto-bot"]');
    await expect(row).toContainText("Automatic (goal: quality)");
    await expect(row.getByTestId("agent-limits")).toHaveText("output up to $15 per 1M · p95 within 2500 ms · 2 allowed models");

    // editing shows what was saved (it used to fall back to "default"), and a change is stored
    await row.getByRole("button", { name: "Edit auto-bot" }).click();
    await expect(page.getByRole("dialog").getByLabel("This agent uses")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "This agent uses" })).toContainText("Automatic");
    await expect(page.getByRole("dialog").getByLabel("Max output price")).toHaveValue("15");
    await expect(page.getByRole("dialog").getByLabel("Max latency")).toHaveValue("2500");
    await page.getByRole("dialog").getByLabel("Max output price").fill("");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0); // closes when the save succeeded (the success message alone could be the previous one)
    await expect.poll(async () => ((await rows(`model_profiles?org_id=eq.${orgId}&name=eq.auto-bot&select=limits`))[0] as { limits: Record<string, unknown> }).limits).toEqual({ max_latency_ms: 2500, allowed_models: ["gpt-5-mini", "gpt-5"] });

    // switching to a specific model clears the limits (they mean nothing there)
    await row.getByRole("button", { name: "Edit auto-bot" }).click();
    await pick(page, "This agent uses", /A specific model/);
    await pick(page, "Model", "gpt-5-mini");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(async () => (await rows(`model_profiles?org_id=eq.${orgId}&name=eq.auto-bot&select=mode,limits`))[0]).toEqual({ mode: "specific", limits: {} });
  });

  test("an agent can try a cheaper model first; it is stored, validated, shown and switched off", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Agents" }).click();
    await page.getByRole("button", { name: "New agent" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name", { exact: true }).fill("cheap-first");
    await pick(page, "Model", "gpt-5", true);
    await expect(dlg.getByText("Cheap model", { exact: true })).toHaveCount(0); // off by default
    await dlg.getByRole("switch", { name: "Try a cheaper model first" }).click();
    // no cheap model chosen, and the same model as the agent's own: both are explained and nothing is saved
    await dlg.getByRole("button", { name: "Create agent" }).click();
    await expect(dlg.getByRole("alert")).toContainText("choose the model that answers first");
    await pick(page, "Cheap model", "gpt-5", true);
    await dlg.getByRole("button", { name: "Create agent" }).click();
    await expect(dlg.getByRole("alert")).toContainText("different model");
    expect(await rows(`model_profiles?org_id=eq.${orgId}&name=eq.cheap-first&select=id`)).toHaveLength(0);
    await pick(page, "Cheap model", "gpt-5-nano", true);
    await dlg.getByRole("button", { name: "Create agent" }).click();
    await expect(page.getByText("Agent created.")).toBeVisible();
    const get = async () => ((await rows(`model_profiles?org_id=eq.${orgId}&name=eq.cheap-first&select=cascade`))[0] as { cascade: unknown }).cascade;
    expect(await get()).toEqual({ model: "gpt-5-nano" }); // all three checks = the default, stored without a list
    const row = page.locator('[data-testid="agent-row"][data-agent="cheap-first"]');
    await expect(row.getByTestId("agent-cascade")).toHaveText("gpt-5-nano first, then the normal model if the answer is empty, refused or not valid JSON");

    // fewer checks are stored as a list; editing shows what was saved
    await row.getByRole("button", { name: "Edit cheap-first" }).click();
    await expect(page.getByRole("dialog").getByRole("switch", { name: "Try a cheaper model first" })).toBeChecked();
    await expect(page.getByRole("combobox", { name: "Cheap model" })).toContainText("gpt-5-nano");
    await page.getByRole("dialog").getByRole("button", { name: /Use the normal model/ }).click();
    await page.getByRole("option", { name: "Empty answer" }).click();
    await page.getByRole("option", { name: "Not valid JSON when JSON was asked for" }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(get).toEqual({ model: "gpt-5-nano", checks: ["refusal"] });
    await expect(row.getByTestId("agent-cascade")).toHaveText("gpt-5-nano first, then the normal model if the answer is refused");

    // switched off: stored as {} and not shown
    await row.getByRole("button", { name: "Edit cheap-first" }).click();
    await page.getByRole("dialog").getByRole("switch", { name: "Try a cheaper model first" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(get).toEqual({});
    await expect(row.getByTestId("agent-cascade")).toHaveCount(0);
  });

  test("the routing page summarizes the cascade from the request log, for each period", async ({ page }) => {
    await signInToOrg(page);
    for (const [days, hours] of [[7, 7 * 24], [1, 24]] as const) {
      await page.goto(`/routing?days=${days}`);
      await expect(page.getByRole("heading", { name: "Auto routing", level: 1 })).toBeVisible();
      const want = cInWindow(hours);
      const valid = want.filter((s) => s.cascade.startsWith("{")).map((s) => JSON.parse(s.cascade) as { escalated: boolean; steps: { role: string; outcome: string; check?: string; cost_usd: number }[] });
      const rejected = valid.flatMap((r) => r.steps.filter((x) => x.role === "cheap" && x.outcome !== "accepted"));
      const sum = page.getByTestId("cascade-summary");
      await expect(sum, `${days} day(s)`).toBeVisible();
      await expect(sum.getByTestId("cascade-total")).toHaveAttribute("data-value", String(want.length)); // includes the damaged record
      await expect(sum.getByTestId("cascade-escalated")).toHaveAttribute("data-value", String(valid.filter((r) => r.escalated).length));
      const accepted = valid.filter((r) => !r.escalated).length;
      await expect(sum.getByTestId("cascade-accepted")).toHaveText(`${Math.round((accepted / valid.length) * 100)}%`);
      const wasted = rejected.reduce((t, x) => t + x.cost_usd, 0);
      await expect.poll(async () => Number(await sum.getByTestId("cascade-wasted").getAttribute("data-value"))).toBeCloseTo(wasted, 9);
      const reasons = new Map<string, number>();
      for (const x of rejected) { const k = x.outcome === "error" ? "error" : x.check!; reasons.set(k, (reasons.get(k) ?? 0) + 1); }
      await expect(sum.getByTestId("cascade-reason")).toHaveCount(reasons.size);
      for (const [k, n] of reasons) await expect(sum.locator(`[data-testid="cascade-reason"][data-check="${k}"]`)).toHaveAttribute("data-requests", String(n));
    }
  });

  test("Why this model? scores the candidates for a sample prompt", async ({ page }) => {
    await signInToOrg(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Model rules" }).click();
    await page.getByLabel("Model in the request").fill("auto");
    await page.getByRole("button", { name: "Explain" }).click();
    await expect(page.getByTestId("explanation")).toContainText("Add a sample prompt");
    await expect(page.getByTestId("explain-model")).toHaveText("(chosen automatically)");
    await page.getByLabel(/Sample prompt/).fill("Extract the invoice number from this text as JSON: INV-2041 due Friday.");
    await pick(page, "x-gateway-goal (auto)", "cost");
    await page.getByRole("button", { name: "Explain" }).click();
    const ex = page.getByTestId("explanation");
    const cands = ex.getByTestId("routing-candidate");
    await expect.poll(async () => cands.count()).toBeGreaterThan(5); // every chat model of the catalog is scored
    const rowsData = await cands.evaluateAll((els) => els.map((e) => ({ model: e.getAttribute("data-model")!, score: Number(e.getAttribute("data-score")), chosen: e.getAttribute("data-chosen") === "true" })));
    expect(rowsData.filter((r) => r.chosen)).toHaveLength(1);
    expect(rowsData[0].chosen).toBe(true); // the best score is first and is the chosen one
    expect(rowsData.map((r) => r.score)).toEqual([...rowsData.map((r) => r.score)].sort((a, b) => b - a));
    await expect(page.getByTestId("explain-model")).toHaveText(rowsData[0].model);
    await expect(page.getByTestId("explain-reason")).toContainText("auto (goal cost, task");
    await expect(ex.getByTestId("routing-summary")).toContainText("goal cost");
    await expect(ex.getByTestId("routing-why")).toContainText(`${rowsData[0].model} scored highest`);
  });

  test("the new pages are accessible and fit a phone, in light and dark", async ({ page }) => {
    test.setTimeout(240_000);
    await signInToOrg(page);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => localStorage.setItem("gw-theme", t), theme);
      await page.setViewportSize({ width: 390, height: 800 });
      await page.goto("/routing?days=7");
      await expect(page.getByTestId("routing-row").first()).toBeVisible();
      await page.waitForTimeout(600);
      const scan = async (what: string) => {
        const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
        expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${what} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")} ${(v.nodes[0]?.html ?? "").slice(0, 160)}`)).toEqual([]);
      };
      await expect(page.getByTestId("cascade-summary")).toBeVisible();
      await scan("routing page");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.getByRole("button", { name: "Details of request req_rt0001" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.waitForTimeout(600); // the dialog is still fading in: axe would measure a half-transparent colour
      await scan("routing details");
      await page.keyboard.press("Escape");
      await page.goto("/agents");
      await page.getByRole("button", { name: "New agent" }).click();
      await pick(page, "This agent uses", /Automatic/);
      await page.getByRole("switch", { name: "Try a cheaper model first" }).click();
      await expect(page.getByRole("combobox", { name: "Cheap model" })).toBeVisible();
      await expect(page.getByRole("listbox")).toHaveCount(0); // the dropdown has finished closing
      await page.waitForTimeout(600);
      await scan("agent editor");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
    }
  });
});
