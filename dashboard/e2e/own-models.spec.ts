import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteRows, ensureUser, insertRows, PASSWORD, rows, rpc } from "./helpers";

// Phase 5 F8: the own-model wizard, the request page and the list. Works on its OWN project ("pw-own-model"); the base models, the dataset and the
// operator are created here and removed afterwards. The operator quotes through the real database function.
const OWNER = "dash-owner@gateway.local";
const OPERATOR = "pw-own-model-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY!;
let org = "";
let project = "";
let opId = "";
let datasetId = "";
let startBalance = 0;
const balance = async () => Number(((await rows(`org_balances?org_id=eq.${org}&select=balance_micro`))[0] as { balance_micro: number } | undefined)?.balance_micro ?? 0);
/** Puts the org's credit at exactly this amount (a ledger adjustment; the ledger is append-only, so the lines stay). */
async function setBalance(micro: number) {
  const diff = micro - (await balance());
  if (diff) await rpc("billing_apply", { p_org: org, p_kind: "adjustment", p_amount: diff, p_idem: `pw-om-${Date.now()}-${Math.random()}`, p_ref: "own models e2e", p_meta: {} });
}

async function operatorRpc(fn: string, body: unknown) {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: OPERATOR, password: PASSWORD }) });
  const token = (await t.json()).access_token as string;
  const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function wipe() {
  await deleteRows(`own_model_requests?project_id=eq.${project}`);
  await deleteRows(`eval_runs?project_id=eq.${project}`);   // the quality check started by delivery refers to the dataset
  await deleteRows(`datasets?project_id=eq.${project}`);
  await deleteRows(`model_rules?org_id=eq.${org}&target=eq.pw-live-v1`);   // the rollout (F15)
  await deleteRows(`canary_trials?project_id=eq.${project}`);
  await deleteRows(`quality_monitors?project_id=eq.${project}`);
  await deleteRows(`models?owner_org_id=eq.${org}&public_name=in.(pw-live-v1,pw-ver-v1)`);
  await deleteRows("providers?id=eq.selfhost-pw-om");
  await deleteRows("catalog_changes?label=like.*pw-live-v1*");
  await deleteRows("tunable_base_models?hf_repo=like.pw-om/*");
  if (project && (await chUp())) await chExec(`ALTER TABLE gateway.requests DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`).catch(() => {});
  if (opId) await deleteRows(`platform_admins?user_id=eq.${opId}`);
}

test.beforeAll(async () => {
  const uid = await ensureUser(OWNER);
  opId = await ensureUser(OPERATOR);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-own-model&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-own-model" }))[0].id as string);
  await wipe();
  startBalance = await balance();
  await setBalance(150_000_000);
  await insertRows("providers", { id: "selfhost-pw-om", display_name: "PW server", badge: "PW", kind: "built-in", adapter: "selfhost", enabled: true, sort: 96 });
  const lic = { license: "MIT", license_url: "https://example.com/license", license_checked_at: "2026-11-26", enabled: true };
  await insertRows("tunable_base_models", [
    { hf_repo: "pw-om/Tiny-1B", display_name: "PW Tiny 1B", params_b: 1.5, context_length: 8192, good_for: ["support"], min_examples: 3, max_examples: 100, train_price_usd_per_1k: 2, input_price_per_1m: 0.4, output_price_per_1m: 1.2, ...lic },
    { hf_repo: "pw-om/Large-27B", display_name: "PW Large 27B", params_b: 27, context_length: 8192, good_for: [], min_examples: 3, max_examples: 100, train_price_usd_per_1k: 9, input_price_per_1m: 0, output_price_per_1m: 0, ...lic },
    { hf_repo: "pw-om/Hungry-7B", display_name: "PW Hungry 7B", params_b: 7, context_length: 8192, good_for: [], min_examples: 1000, max_examples: 5000, train_price_usd_per_1k: 4, input_price_per_1m: 0, output_price_per_1m: 0, ...lic },
  ]);
  const ds = (await insertRows("datasets", { org_id: org, project_id: project, name: "pw-train", purpose: "training",
    report: { read: 8, kept: 8, train: 6, held_out: 2, removed: {}, tokens: { p50: 100, p95: 800, total: 800 }, use_cases: { support: 8 }, models: { "gpt-5-mini": 8 }, avg_score: null, scored: 0, warnings: [] } }))[0];
  datasetId = ds.id as string;
  await insertRows("dataset_items", [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ org_id: org, dataset_id: datasetId, input_messages: [{ role: "user", content: `question ${i}` }], original_answer: `a${i}`, expected_answer: `a${i}`, held_out: i > 6 })));
  await insertRows("platform_admins", { user_id: opId });
  // 10 answered requests on gpt-5-mini: 1,000,000 prompt + 500,000 completion tokens, $10 billed; plus rows that must NOT count (cache hit, error, playground, 40 days old)
  if (await chUp()) {
    const row = (i: string, o: Record<string, unknown>) => JSON.stringify({ request_id: `req_pwom${i}`, created_at: new Date(Date.now() - 3600_000).toISOString(), org_id: org, project_id: project, model: "gpt-5-mini", status: 200, prompt_tokens: 100_000, completion_tokens: 50_000, cost_usd: 0.5, billed_usd: 1, cache: "", source: "app", ...o });
    const good = Array.from({ length: 10 }, (_, i) => row(String(i), {}));
    const ignored = [row("h", { cache: "hit" }), row("e", { status: 500 }), row("p", { source: "playground" }), row("o", { created_at: new Date(Date.now() - 40 * 86400_000).toISOString() })];
    await chExec("INSERT INTO gateway.requests SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [...good, ...ignored].join("\n"));
  }
});
test.afterAll(async () => { if (project) await wipe(); if (org) await setBalance(startBalance); });

async function open(page: Page, path: string, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.context().addCookies([{ name: "gw_project", value: project, url: "http://localhost:3000" }, { name: "gw_org", value: org, url: "http://localhost:3000" }]);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
  await page.goto(path);
}
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const option = (page: Page, name: string) => page.getByTestId("base-model-option").filter({ hasText: name });

test.describe.serial("own models", () => {
  test("the list starts empty and explains what to do", async ({ page }) => {
    await open(page, "/own-models");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Own models");
    await expect(page.getByText("No requests yet.")).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
  });

  test("the wizard recommends a model for the goal, explains the ones that do not fit, and sends the request", async ({ page }) => {
    await open(page, "/own-models/new");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Ask for an own model");
    await expect(page.getByRole("radio", { name: /pw-train v1/ })).toBeChecked();
    await expect(page.getByText("6 for training, 2 held back for testing")).toBeVisible();
    // cheaper: the small model made for support is recommended
    await expect(option(page, "PW Tiny 1B").getByText("Recommended")).toBeVisible();
    await expect(option(page, "PW Tiny 1B")).toContainText("made for support");
    await expect(option(page, "PW Large 27B").getByText("Recommended")).toHaveCount(0);
    // the one that needs more examples is shown with its reason and cannot be chosen
    const hungry = option(page, "PW Hungry 7B");
    await expect(hungry).toContainText("Does not fit: needs at least 1,000 training examples, your dataset has 6");
    await expect(hungry.getByRole("radio")).toBeDisabled();
    // better: the recommendation moves to the large model
    await page.getByRole("radio", { name: /Better/ }).check();
    await expect(option(page, "PW Large 27B").getByText("Recommended")).toBeVisible();
    await expect(option(page, "PW Tiny 1B").getByText("Recommended")).toHaveCount(0);
    expect(await axeSerious(page)).toEqual([]);
    // a bad name is explained on the page and nothing is sent
    // the savings estimate follows the chosen base model and matches the hand calculation (the 4 rows that must not count are left out)
    await page.getByRole("radio", { name: /Cheaper/ }).check();
    await expect(page.getByTestId("savings")).toContainText("$10.00/month now → about $1.00/month on your own model.");
    await expect(page.getByTestId("savings")).toContainText("You would save about $9.00 a month. Training costs $0.01 once, so it pays for itself in less than a month.");
    await page.getByRole("radio", { name: /Better/ }).check();
    await page.getByLabel("Name of your model").fill("Bad Name!");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.locator("[data-slot=alert-root]")).toContainText("lowercase letters");
    await page.getByLabel("Name of your model").fill("pw-support-bot");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page).toHaveURL(/\/own-models\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("pw-support-bot");
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    await expect(page.getByTestId("history")).toContainText("You: Waiting for a price");
    await expect(page.getByText("PW Large 27B")).toBeVisible();
    await expect(page.getByTestId("savings")).toContainText("$10.00/month now → about $0.00/month"); // the large model has the default price 0 in this seed
    expect(await axeSerious(page)).toEqual([]);
  });

  test("the dataset was locked by the request", async ({ page }) => {
    await open(page, `/datasets/${datasetId}`);
    await expect(page.getByTestId("frozen-note")).toBeVisible();
  });

  test("the operator's price appears; the customer accepts it; cancelling is gone once training starts", async ({ page }) => {
    await open(page, "/own-models");
    await expect(page.getByTestId("own-model-row")).toHaveCount(1);
    await page.getByRole("link", { name: "pw-support-bot" }).click();
    await expect(page).toHaveURL(/\/own-models\/[0-9a-f-]{36}$/);
    const id = page.url().split("/").pop()!;
    await operatorRpc("platform_own_model_quote", { p_request: id, p_train: 100, p_input: 0.4, p_output: 1.2, p_note: "Fixed price for this dataset." });
    await page.reload();
    await expect(page.getByTestId("request-status")).toHaveText("Price ready");
    const quote = page.getByTestId("quote-card");
    await expect(quote).toContainText("Training $100.00 once, then $0.40 per 1M input tokens and $1.20 per 1M output tokens.");
    await expect(quote).toContainText("Fixed price for this dataset.");
    // the estimate now uses the quote's prices: $10 now, $1 on the own model, $100 to train = 11.1 months to pay back
    await expect(page.getByTestId("savings")).toContainText("$10.00/month now → about $1.00/month on your own model.");
    await expect(page.getByTestId("savings")).toContainText("Training costs $100.00 once, so it pays for itself in about 11.1 months.");
    await quote.getByRole("button", { name: "Accept this price" }).click();
    const dlg = page.getByRole("dialog", { name: "Accept this price?" });
    await expect(dlg).toContainText("ask us to start training");
    await expect(dlg.getByTestId("charge-note")).toContainText("$100.00 is taken from your credit now (your balance is $150.00)");
    await expect(dlg.getByTestId("charge-note")).toContainText("You get all of it back if you cancel before training starts");
    await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    expect(await axeSerious(page)).toEqual([]);
    await dlg.getByRole("button", { name: "Accept price" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Accepted");
    await expect(page.getByTestId("paid")).toHaveText("Charged $100.00 when you accepted.");
    expect(await balance()).toBe(50_000_000);
    await expect(page.getByTestId("timeline").locator("[data-state=done]")).toHaveCount(2);
    await expect(page.getByTestId("history")).toContainText("You: Accepted");
    await operatorRpc("platform_own_model_move", { p_request: id, p_to: "training" });
    await page.reload();
    await expect(page.getByTestId("request-status")).toHaveText("Training");
    await expect(page.getByRole("button", { name: "Cancel request" })).toHaveCount(0);
    await expect(page.getByTestId("history")).toContainText("Our team: Training");
  });

  test("a second request can be cancelled with a note; the request page passes axe in every theme and at 390 px", async ({ page }) => {
    await open(page, "/own-models/new");
    await page.getByLabel("Name of your model").fill("pw-second");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    for (const [theme, width] of [["dark", 1280], ["light", 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((t) => { localStorage.setItem("gw-theme", t); document.documentElement.classList.toggle("dark", t === "dark"); }, theme);
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await axeSerious(page), `${theme} ${width}`).toEqual([]);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "Cancel request" }).click();
    const dlg = page.getByRole("dialog", { name: "Cancel this request?" });
    await dlg.getByLabel("Why? (optional)").fill("changed my mind");
    await dlg.getByRole("button", { name: "Cancel request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Cancelled");
    await expect(page.getByTestId("history")).toContainText("changed my mind");
    await page.goto("/own-models");
    await expect(page.getByTestId("own-model-row")).toHaveCount(2);
  });

  test("a price above the balance cannot be accepted; after a price change it can, and cancelling refunds it; the credit history shows both lines", async ({ page }) => {
    await open(page, "/own-models/new");
    await page.getByLabel("Name of your model").fill("pw-pay");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    const id = page.url().split("/").pop()!;
    await operatorRpc("platform_own_model_quote", { p_request: id, p_train: 500, p_input: 0.4, p_output: 1.2 });
    await page.reload();
    await expect(page.getByTestId("short-of-credit")).toContainText("You need $500.00 of credit to accept this price and your balance is $50.00");
    await expect(page.getByRole("button", { name: "Accept this price" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Top up on the Billing page" })).toHaveAttribute("href", "/billing");
    expect(await axeSerious(page)).toEqual([]);
    await operatorRpc("platform_own_model_quote", { p_request: id, p_train: 20, p_input: 0.4, p_output: 1.2 });
    await page.reload();
    await expect(page.getByTestId("short-of-credit")).toHaveCount(0);
    await page.getByRole("button", { name: "Accept this price" }).click();
    await page.getByRole("dialog", { name: "Accept this price?" }).getByRole("button", { name: "Accept price" }).click();
    await expect(page.getByTestId("paid")).toHaveText("Charged $20.00 when you accepted.");
    expect(await balance()).toBe(30_000_000);
    await page.getByRole("button", { name: "Cancel request" }).click();
    const dlg = page.getByRole("dialog", { name: "Cancel this request?" });
    await expect(dlg).toContainText("The $20.00 you paid is refunded to your credit in full.");
    await dlg.getByRole("button", { name: "Cancel request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Cancelled");
    await expect(page.getByTestId("paid")).toHaveText("Charged $20.00 when you accepted. Refunded $20.00 in full.");
    expect(await balance()).toBe(50_000_000);
    await page.goto("/billing");
    const ledger = page.getByRole("main");
    await expect(ledger).toContainText("Own-model training refund");
    await expect(ledger).toContainText("Own-model training");
    expect(await axeSerious(page)).toEqual([]);
  });

  test("a delivered model stays hidden until it goes live; then the request page, Models page and billing history show it, at the quoted price with nothing added", async ({ page }) => {
    test.setTimeout(300_000);   // a long test on purpose: delivery, the shadow test, the quality gate, the whole rollout and the retire (about 90 s on a quiet machine; the default 120 s is too close)
    await open(page, "/own-models/new");
    await page.getByLabel("Name of your model").fill("pw-live");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    const id = page.url().split("/").pop()!;
    await operatorRpc("platform_own_model_quote", { p_request: id, p_train: 20, p_input: 0.4, p_output: 1.2 });
    await page.reload();
    await expect(page.getByTestId("prices-final")).toHaveText("These prices are final: nothing is added on top.");
    await page.getByRole("button", { name: "Accept this price" }).click();
    await page.getByRole("dialog", { name: "Accept this price?" }).getByRole("button", { name: "Accept price" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Accepted");
    await operatorRpc("platform_own_model_move", { p_request: id, p_to: "training" });
    await operatorRpc("platform_deliver_own_model", { p_request: id, p_provider: "selfhost-pw-om", p_adapter: "pw-live-v1", p_note: "trained" });
    await page.reload();
    await expect(page.getByTestId("request-status")).toHaveText("Ready to check");
    await expect(page.getByTestId("own-model-live")).toHaveCount(0);
    // the shadow test: nothing replayed yet, then two replayed requests (the worker is covered by its own e2e; here the rows are seeded)
    await expect(page.getByTestId("shadow-text")).toContainText("No requests have been replayed yet. Once your model is delivered, about 2% of your collected gpt-5-mini requests");
    await insertRows("own_model_shadow_results", [
      { org_id: org, request_id: id, sample_request_id: "req_pw1", question: "Where is my order?", original_answer: "In the post.", own_answer: "It shipped yesterday.", score: 0.9, verdict: "win", error: null, own_cost_usd: 0.0001, judge_cost_usd: 0.002 },
      { org_id: org, request_id: id, sample_request_id: "req_pw2", question: "Cancel my plan", original_answer: "Use settings.", own_answer: "I cannot help.", score: 0.2, verdict: "loss", error: null, own_cost_usd: 0.0001, judge_cost_usd: 0.002 },
      { org_id: org, request_id: id, sample_request_id: "req_pw3", question: "Refund?", original_answer: "Yes.", own_answer: null, score: null, verdict: null, error: "503: the server is down", own_cost_usd: 0, judge_cost_usd: 0 },
    ]);
    await page.reload();
    await expect(page.getByTestId("shadow-text")).toContainText("Out of 2 replayed requests your model was better in 1, about the same in 0 and worse in 1: 50% as good or better.");
    await expect(page.getByTestId("shadow-text")).toContainText("too few to say much");
    await expect(page.getByTestId("shadow-text")).toContainText("1 replays could not be answered or judged and are not counted.");
    await expect(page.getByTestId("shadow-rate")).toHaveText("50% as good or better · 1 better · 0 about the same · 1 worse");
    await expect(page.getByTestId("shadow-usage")).toContainText("Today 3 of 100 replays");
    await page.getByText("Latest examples (3)").click();
    await expect(page.getByTestId("shadow-examples").locator("li")).toHaveCount(3);
    await expect(page.getByTestId("shadow-examples")).toContainText("no answer (503: the server is down)");
    await expect(page.getByTestId("shadow-examples")).toContainText("Better");
    await expect(page.getByTestId("shadow-examples")).toContainText("Worse");
    expect(await axeSerious(page)).toEqual([]);
    await page.goto("/models");
    await expect(page.getByTestId("your-models")).toHaveCount(0); // delivered, not live: not shown, not callable
    // the quality check has not passed (no eval worker runs here): going live is refused until the operator overrides it with a reason
    await expect(operatorRpc("platform_own_model_move", { p_request: id, p_to: "live" })).rejects.toThrow(/quality check/);
    await page.goto(`/own-models/${id}`);
    await expect(page.getByTestId("gate-status")).toBeVisible();
    await expect(page.getByTestId("gate-text")).not.toContainText("released by hand");
    await operatorRpc("platform_override_own_model_gate", { p_request: id, p_reason: "released by hand in the browser test" });
    await page.goto(`/own-models/${id}`);
    await expect(page.getByTestId("gate-status")).toHaveText("Released after a review");
    await expect(page.getByTestId("gate-text")).toContainText("Our team released your model after a review.");
    await expect(page.getByTestId("gate-text")).not.toContainText("browser test");   // the operator's reason is never shown to the customer
    expect(await axeSerious(page)).toEqual([]);
    await operatorRpc("platform_own_model_move", { p_request: id, p_to: "live" });
    await page.goto(`/own-models/${id}`);
    await expect(page.getByTestId("request-status")).toHaveText("Live");
    const live = page.getByTestId("own-model-live");
    await expect(live).toContainText("pw-live-v1");
    await expect(live).toContainText("gpt-5-mini");   // the model it falls back to
    await expect(live).toContainText("normal price");
    expect(await axeSerious(page)).toEqual([]);

    // the rollout (F15): a share of the requests for gpt-5-mini goes to the own model; the database rows are what the gateway reads
    const ro = page.getByTestId("rollout");
    const text = ro.getByTestId("rollout-text");
    const ruleRows = () => rows(`model_rules?org_id=eq.${org}&target=eq.pw-live-v1&select=id,scope,pattern,split_pct,enabled`) as Promise<{ id: string; scope: string; pattern: string; split_pct: number; enabled: boolean }[]>;
    const trialRows = () => rows(`canary_trials?project_id=eq.${project}&select=id,status,split_pct,candidate,requested,canary_monitor_id,baseline_monitor_id&order=started_at.desc`) as Promise<{ id: string; status: string; split_pct: number; candidate: string; requested: string }[]>;
    await expect(text).toContainText("Every request for gpt-5-mini still goes to gpt-5-mini. Start with a small share");
    await expect(ro.getByTestId("rollout-100")).toBeDisabled();   // nothing to send all of yet
    await expect(ro.getByTestId("rollout-back")).toHaveCount(0);
    await ro.getByTestId("rollout-5").click();
    await expect(text).toContainText("5% of the requests for gpt-5-mini go to pw-live-v1");
    await expect(text).toContainText("The other 95% still go to gpt-5-mini.");
    let rl = await ruleRows();
    expect(rl).toHaveLength(1);
    expect(rl[0]).toMatchObject({ scope: "project", pattern: "gpt-5-mini", split_pct: 5, enabled: true });
    expect(await trialRows()).toMatchObject([{ status: "running", split_pct: 5, candidate: "pw-live-v1", requested: "gpt-5-mini" }]);
    expect(await rows(`quality_monitors?project_id=eq.${project}&select=id`)).toHaveLength(2);
    await expect(ro.getByTestId("rollout-scores")).toContainText("Judged so far: pw-live-v1 no score yet (0 judged) · gpt-5-mini no score yet (0 judged)");
    await expect(ro.getByTestId("rollout-5")).toBeDisabled();     // already at 5%
    await ro.getByTestId("rollout-25").click();
    await expect(text).toContainText("25% of the requests for gpt-5-mini go to pw-live-v1");
    const rl2 = await ruleRows();
    expect(rl2).toHaveLength(1);                                  // the same rule moved, no second one
    expect(rl2[0].id).toBe(rl[0].id);
    expect(rl2[0].split_pct).toBe(25);
    expect((await trialRows())[0].split_pct).toBe(25);
    expect(await axeSerious(page)).toEqual([]);
    // all requests: asks first, then applies the trial
    await ro.getByTestId("rollout-100").click();
    const all = page.getByRole("dialog", { name: "Send all requests to your model?" });
    await expect(all).toContainText("If your model cannot answer, gpt-5-mini still answers instead");
    await all.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    expect(await axeSerious(page)).toEqual([]);
    await all.getByRole("button", { name: "Send all requests" }).click();
    await expect(text).toContainText("Every request for gpt-5-mini goes to pw-live-v1");
    expect((await ruleRows())[0].split_pct).toBe(100);
    expect((await trialRows())[0].status).toBe("applied");
    for (const b of ["rollout-5", "rollout-25", "rollout-100"]) await expect(ro.getByTestId(b)).toBeDisabled();
    // rolling back asks first and puts everything back
    await ro.getByTestId("rollout-back").click();
    const back = page.getByRole("dialog", { name: "Roll back?" });
    await expect(back).toContainText("within about a minute");
    await back.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    expect(await axeSerious(page)).toEqual([]);
    await back.getByRole("button", { name: "Roll back" }).click();
    await expect(text).toContainText("Every request for gpt-5-mini still goes to gpt-5-mini.");
    expect(await ruleRows()).toHaveLength(0);
    expect((await trialRows())[0].status).toBe("applied");        // a record of what was tried
    await expect(ro.getByTestId("rollout-back")).toHaveCount(0);
    // a rule made by hand on the Model rules page is reported, and 100% cannot be sent without a share running
    await insertRows("model_rules", [{ org_id: org, scope: "org", scope_id: null, pattern: "gpt-5-mini", action: "model", target: "pw-live-v1", priority: 100, enabled: true, split_pct: 100 }]);
    await page.reload();
    await expect(text).toContainText("A rule you made on the Model rules page sends requests for gpt-5-mini to pw-live-v1");
    await ro.getByTestId("rollout-back").click();
    await page.getByRole("dialog", { name: "Roll back?" }).getByRole("button", { name: "Roll back" }).click();
    await expect(text).toContainText("still goes to gpt-5-mini.");
    expect(await ruleRows()).toHaveLength(0);
    // 390 px: the card and its buttons fit
    await page.setViewportSize({ width: 390, height: 900 });
    await ro.getByTestId("rollout-25").click();
    await expect(text).toContainText("25% of the requests");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(await axeSerious(page)).toEqual([]);
    await page.setViewportSize({ width: 1280, height: 800 });
    // the rollout is left running on purpose: retiring the model below must remove it by itself

    await page.goto("/models");
    const mine = page.getByTestId("your-model").filter({ hasText: "pw-live-v1" });
    await expect(mine).toBeVisible();
    await expect(mine).toContainText("$0.40 per 1M input tokens");   // the quoted price, not $0.42 (5% markup)
    await expect(mine).toContainText("$1.20 per 1M output tokens");
    await expect(mine).toContainText("Live");
    expect(await axeSerious(page)).toEqual([]);
    await page.setViewportSize({ width: 390, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.goto(`/models/pw-live-v1`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("pw-live-v1");
    // retiring switches it off again: it leaves the Models page
    expect(await ruleRows()).toHaveLength(1);   // the 25% rollout is still there
    await operatorRpc("platform_own_model_move", { p_request: id, p_to: "retired" });
    expect(await ruleRows()).toHaveLength(0);   // retiring removed its rule in the same step
    expect((await trialRows())[0]).toMatchObject({ status: "discarded" });
    await page.goto("/models");
    await expect(page.getByTestId("your-models")).toHaveCount(0);
  });

  test("a new version: asked for from a live model with the settings copied, one at a time, shown next to the first", async ({ page }) => {
    const base = (await rows("tunable_base_models?hf_repo=eq.pw-om/Tiny-1B&select=id"))[0] as { id: string };
    const model = (await insertRows("models", { public_name: "pw-ver-v1", owner_org_id: org, display_name: "pw-ver-v1", family: "x", capabilities: { chat: true, streaming: true }, kind: "chat", context_length: 8192, enabled: true, released: true, fallback_model: "gpt-5-mini" }))[0];
    const v1 = (await insertRows("own_model_requests", { org_id: org, project_id: project, name: "pw-ver", dataset_id: datasetId, dataset_name: "pw-train", dataset_version: 1, train_examples: 6, held_out_examples: 2, base_model_id: base.id,
      base_model_repo: "pw-om/Tiny-1B", base_model_label: "PW Tiny 1B", source_model: "gpt-5-mini", goal: "cheaper", status: "live", train_price_usd: 1, input_price_per_1m: 0.4, output_price_per_1m: 1.2, model_id: model.id }))[0].id as string;
    await open(page, `/own-models/${v1}`);
    await expect(page.getByTestId("versions")).toHaveCount(0);   // one version: nothing to put side by side
    const card = page.getByTestId("new-version");
    await expect(card).toContainText("pw-ver-v1 keeps answering until the new version is live");
    await card.getByRole("button", { name: "Request a new version" }).click();
    const dlg = page.getByRole("dialog", { name: "Request a new version of pw-ver" });
    await expect(dlg).toContainText("The base model (PW Tiny 1B), the model it replaces (gpt-5-mini) and the goal are copied from pw-ver-v1");
    await dlg.getByLabel("Note for us (optional)").fill("newer data");
    await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    expect(await axeSerious(page)).toEqual([]);
    await dlg.getByRole("button", { name: "Send request" }).click();
    await expect(page).toHaveURL(new RegExp(`/own-models/(?!${v1})[0-9a-f-]{36}$`));
    const v2 = page.url().split("/").pop()!;
    await expect(page.getByRole("heading", { level: 1 })).toContainText("pw-ver (version 2)");
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for a price");
    await expect(page.getByTestId("history")).toContainText("Version 2 of pw-ver, replacing version 1");
    expect((await rows(`own_model_requests?id=eq.${v2}&select=name,version,parent_id,base_model_id,source_model,goal,note,dataset_id`))[0]).toMatchObject({ name: "pw-ver", version: 2, parent_id: v1, base_model_id: base.id, source_model: "gpt-5-mini", goal: "cheaper", note: "newer data", dataset_id: datasetId });
    // both versions are listed on both pages; the list tells them apart
    const versions = page.getByTestId("versions");
    await expect(versions.getByTestId("version")).toHaveCount(2);
    await expect(versions.locator('[data-version="1"]')).toContainText("pw-ver-v1");
    await expect(versions.locator('[data-version="1"]')).toContainText("Live");
    await expect(versions.locator('[data-version="2"]')).toContainText("(this page)");
    await expect(versions.locator('[data-version="2"]')).toContainText("Waiting for a price");
    await page.goto("/own-models");
    await expect(page.getByTestId("own-model-row").filter({ hasText: "pw-ver (version 2)" })).toHaveCount(1);
    await expect(page.getByTestId("own-model-row").filter({ hasText: "pw-ver" })).toHaveCount(2);              // both versions are listed
    await expect(page.getByTestId("own-model-row").filter({ hasText: "(version 2)" })).toHaveCount(1);        // and only the second says its version
    // one at a time: while version 2 is on its way, another is refused, inside the dialog
    await page.goto(`/own-models/${v1}`);
    await expect(page.getByTestId("versions").getByTestId("version")).toHaveCount(2);
    await page.getByTestId("new-version").getByRole("button", { name: "Request a new version" }).click();
    const again = page.getByRole("dialog", { name: "Request a new version of pw-ver" });
    await again.getByRole("button", { name: "Send request" }).click();
    await expect(again).toContainText("a newer version of pw-ver is already on its way");
    expect(await rows(`own_model_requests?project_id=eq.${project}&name=eq.pw-ver&select=id`)).toHaveLength(2);
    await again.getByRole("button", { name: "Cancel" }).click();
    await expect(again).toBeHidden();   // axe must not look while the dialog is still fading out
    expect(await axeSerious(page)).toEqual([]);
    await page.setViewportSize({ width: 390, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    expect(await axeSerious(page)).toEqual([]);
  });
});
