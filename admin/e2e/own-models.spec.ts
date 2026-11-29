import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Operator: the own-model queue and the audited training-data export (Phase 5 F10a). Needs the dev stack. Creates its own project, base model, dataset
// and requests with the service key and removes them afterwards. A real customer session proves the operator functions refuse customers.
const OPERATOR = "e2e-ownmodels-operator@gateway.local";
const CUSTOMER = "e2e-ownmodels-customer@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY!;
const REPO = "e2e-om/Tiny-1B";
let startBalance = 0;
let operatorId = "", customerId = "", org = "", project = "", dataset = "", base = "", quoted = "", fresh = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}
async function customerToken() {
  const t = await fetch(`${SB}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: PUB, "Content-Type": "application/json" }, body: JSON.stringify({ email: CUSTOMER, password: PASSWORD }) });
  return (await t.json()).access_token as string;
}
const balance = async () => Number(((await rows(`org_balances?org_id=eq.${org}&select=balance_micro`))[0] as { balance_micro: number } | undefined)?.balance_micro ?? 0);
async function setBalance(micro: number) {
  const diff = micro - (await balance());
  if (diff) await svc("POST", "rpc/billing_apply", { p_org: org, p_kind: "adjustment", p_amount: diff, p_idem: `adm-om-${Date.now()}-${Math.random()}`, p_ref: "operator own models e2e", p_meta: {} });
}
async function cleanup() {
  if (org) await svc("DELETE", `model_rules?org_id=eq.${org}&target=eq.e2e-om-deliver-v1`);   // a rollout (F15)
  if (org) await svc("DELETE", `models?owner_org_id=eq.${org}&public_name=in.(e2e-om-deliver-v1,e2e-ver-v1,e2e-ver-v2)`);
  await svc("DELETE", "providers?id=eq.selfhost-e2e-om");
  await svc("DELETE", "catalog_changes?label=like.*e2e-om-deliver*");
  if (project) await svc("DELETE", `own_model_requests?project_id=eq.${project}`);
  if (project) await svc("DELETE", `eval_runs?project_id=eq.${project}`);   // the quality checks started by delivery refer to the dataset
  if (project) await svc("DELETE", `datasets?project_id=eq.${project}`);
  await svc("DELETE", `tunable_base_models?hf_repo=eq.${encodeURIComponent(REPO)}`);
  if (project) await svc("DELETE", `projects?id=eq.${project}`);
  if (operatorId) await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
}
async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OPERATOR);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OPERATOR);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}
async function axeClean(page: Page, where: string) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
    await page.waitForTimeout(500);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${where} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

test.beforeAll(async () => {
  operatorId = await ensureUser(OPERATOR);
  customerId = await ensureUser(CUSTOMER);
  org = ((await rows(`org_members?user_id=eq.${customerId}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  await svc("DELETE", `platform_admins?user_id=eq.${operatorId}`);
  startBalance = await balance();
  const old = (await rows(`projects?org_id=eq.${org}&name=eq.e2e-own-models-admin&select=id`)) as { id: string }[];
  if (old[0]) { project = old[0].id; await cleanup(); project = ""; }
  await svc("POST", "platform_admins", { user_id: operatorId });
  await svc("POST", "providers", { id: "selfhost-e2e-om", display_name: "E2E vLLM server", badge: "EV", kind: "built-in", adapter: "selfhost", enabled: true, sort: 97 });
  project = (await svc("POST", "projects", { org_id: org, name: "e2e-own-models-admin" }))[0].id;
  base = (await svc("POST", "tunable_base_models", { hf_repo: REPO, display_name: "E2E Tiny 1B", min_examples: 1, max_examples: 100, license: "MIT", license_url: "https://example.com/l", license_checked_at: "2026-11-27", enabled: true }))[0].id;
  dataset = (await svc("POST", "datasets", { org_id: org, project_id: project, name: "e2e-om-set", purpose: "training",
    report: { read: 9, kept: 3, train: 2, held_out: 1, removed: { duplicates: 4, "too short": 2 }, tokens: { p50: 50, p95: 300, total: 900 }, use_cases: { support: 3 }, models: { "gpt-5-mini": 3 }, warnings: ["only 3 examples"] } }))[0].id;
  await svc("POST", "dataset_items", [
    { org_id: org, dataset_id: dataset, input_messages: [{ role: "user", content: "How do I reset my password?" }], original_answer: "orig reset", expected_answer: "Use the reset link.", held_out: false },
    { org_id: org, dataset_id: dataset, input_messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Where is my invoice?" }], original_answer: "In Billing.", expected_answer: null, held_out: false },
    { org_id: org, dataset_id: dataset, input_messages: [{ role: "user", content: "Can I get a refund?" }], original_answer: "Yes, within 30 days.", expected_answer: null, held_out: true },
  ]);
  const req = (name: string, extra: object) => ({ org_id: org, project_id: project, name, dataset_id: dataset, dataset_name: "e2e-om-set", dataset_version: 1, train_examples: 2, held_out_examples: 1, base_model_id: base, base_model_repo: REPO, base_model_label: "E2E Tiny 1B",
    source_model: "gpt-5-mini", goal: "cheaper", created_by: customerId, ...extra });
  quoted = (await svc("POST", "own_model_requests", req("e2e-om-quoted", { status: "quoted", train_price_usd: 100, input_price_per_1m: 0.4, output_price_per_1m: 1.2, quote_note: "Fixed price." })))[0].id;
  fresh = (await svc("POST", "own_model_requests", req("e2e-om-fresh", { status: "requested" })))[0].id;
  await svc("POST", "own_model_events", [{ request_id: quoted, org_id: org, to_status: "requested", actor_kind: "customer" }, { request_id: fresh, org_id: org, to_status: "requested", actor_kind: "customer" }]);
});
test.afterAll(async () => { await cleanup(); if (org) await setBalance(startBalance); });

test.describe.serial("operator: own models", () => {
  test("a customer is refused by every operator function and cannot read the export log", async () => {
    const token = await customerToken();
    const call = (fn: string, body: unknown) => fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    for (const [fn, body] of [["platform_list_own_models", {}], ["platform_get_own_model", { p_request: quoted }], ["platform_export_training_dataset", { p_request: quoted, p_part: "train" }]] as const) {
      const r = await call(fn, body);
      expect(r.status, fn).toBe(403);
      expect((await r.json()).code, fn).toBe("42501");
    }
    const log = await fetch(`${SB}/rest/v1/own_model_exports?select=id`, { headers: { apikey: PUB, Authorization: `Bearer ${token}` } });
    expect([401, 403]).toContain(log.status);
    expect(await rows(`own_model_exports?request_id=eq.${quoted}`)).toHaveLength(0);
  });

  test("the queue lists requests, counts them by status and filters", async ({ page }) => {
    await signIn(page);
    await page.getByRole("link", { name: "Own models", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Own models", exact: true, level: 1 })).toBeVisible();
    const mine = page.getByTestId("queue-row").filter({ hasText: "e2e-om-" });
    await expect(mine).toHaveCount(2);
    await expect(mine.filter({ hasText: "e2e-om-quoted" })).toContainText("$100.00");
    await expect(mine.filter({ hasText: "e2e-om-quoted" })).toContainText("e2e-ownmodels-customer@gateway.local");
    await expect(mine.filter({ hasText: "e2e-om-fresh" })).toContainText("Needs a price");
    await page.getByRole("link", { name: /^Needs a price \(/ }).click();
    await expect(page).toHaveURL(/status=requested/);
    await expect(page.getByRole("link", { name: /^Needs a price \(/ })).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("queue-row").filter({ hasText: "e2e-om-fresh" })).toHaveCount(1);
    await expect(page.getByTestId("queue-row").filter({ hasText: "e2e-om-quoted" })).toHaveCount(0);
    await axeClean(page, "queue");
    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });

  test("the detail shows the health report, a masked preview and the history", async ({ page }) => {
    await signIn(page);
    await page.goto(`/own-models/${quoted}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("e2e-om-quoted");
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for the customer");
    await expect(page.getByTestId("health")).toContainText("Read 9 samples, kept 3 (2 to train on, 1 held out)");
    await expect(page.getByTestId("health")).toContainText("4 duplicates");
    await expect(page.getByTestId("health")).toContainText("2 too short");
    await expect(page.getByTestId("health")).toContainText("Note: only 3 examples");
    const samples = page.getByTestId("samples");
    await expect(samples.getByTestId("preview-example")).toHaveCount(3);
    await expect(samples).toContainText("Use the reset link.");   // the expected answer wins over the production answer
    await expect(samples).toContainText("In Billing.");
    await expect(samples).toContainText("Yes, within 30 days.");
    await expect(page.getByTestId("history")).toContainText("Customer: Needs a price");
    await expect(page.getByTestId("export-log")).toHaveCount(0);
    await axeClean(page, "detail");
    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  });

  test("the operator downloads valid JSONL files and each download is logged", async ({ page }) => {
    await signIn(page);
    await page.goto(`/own-models/${quoted}`);
    const read = async (name: string) => {
      const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
      const path = await dl.path();
      const text = (await import("node:fs")).readFileSync(path!, "utf8");
      return { file: dl.suggestedFilename(), lines: text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { messages: { role: string; content: string }[] }) };
    };
    const train = await read("Download training file (JSONL)");
    expect(train.file).toBe("e2e-om-quoted-train.jsonl");
    expect(train.lines).toHaveLength(2);
    for (const l of train.lines) { expect(l.messages.at(-1)!.role).toBe("assistant"); expect(l.messages.at(-2)!.role).toBe("user"); }
    expect(train.lines.map((l) => l.messages.at(-1)!.content).sort()).toEqual(["In Billing.", "Use the reset link."]);
    expect(train.lines.find((l) => l.messages[0].role === "system")?.messages[0].content).toBe("Be brief.");
    const held = await read("Download held-out file (JSONL)");
    expect(held.file).toBe("e2e-om-quoted-held-out.jsonl");
    expect(held.lines).toHaveLength(1);
    expect(held.lines[0].messages.at(-1)!.content).toBe("Yes, within 30 days.");
    await page.reload();
    await expect(page.getByTestId("export-log").locator("li")).toHaveCount(2);
    await expect(page.getByTestId("export-log")).toContainText(`${OPERATOR} downloaded the held-out file (1 examples)`);
    await expect(page.getByTestId("export-log")).toContainText(`${OPERATOR} downloaded the training file (2 examples)`);
    const audit = (await rows(`own_model_exports?request_id=eq.${quoted}&select=actor,part,row_count&order=id`)) as { actor: string; part: string; row_count: number }[];
    expect(audit).toEqual([{ actor: operatorId, part: "train", row_count: 2 }, { actor: operatorId, part: "held_out", row_count: 1 }]);
  });

  test("a request that is not quoted, accepted or in training cannot be downloaded and writes no log line", async ({ page }) => {
    await signIn(page);
    await page.goto(`/own-models/${fresh}`);
    await expect(page.getByRole("button", { name: "Download training file (JSONL)" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Download held-out file (JSONL)" })).toBeDisabled();
    // even a hand-made request is refused by the database (409) and by the route's input check (400)
    const r = await page.request.post(`/own-models/${fresh}/export`, { form: { part: "train" } });
    expect(r.status()).toBe(409);
    expect((await page.request.post(`/own-models/${fresh}/export`, { form: { part: "everything" } })).status()).toBe(400);
    expect(await rows(`own_model_exports?request_id=eq.${fresh}`)).toHaveLength(0);
  });

  test("the queue and the downloads need an operator session", async ({ page, request }) => {
    expect((await request.post(`/own-models/${quoted}/export`, { form: { part: "train" }, maxRedirects: 0 })).status()).not.toBe(200);
    await page.goto("/own-models");
    await expect(page).toHaveURL(/\/login/);
  });

  test("the operator sends a price; the customer pays by accepting; training starts; a failure refunds the whole price", async ({ page }) => {
    await setBalance(100_000_000);
    const id = (await svc("POST", "own_model_requests", { org_id: org, project_id: project, name: "e2e-om-pay", dataset_id: dataset, dataset_name: "e2e-om-set", dataset_version: 1, train_examples: 2, held_out_examples: 1,
      base_model_id: base, base_model_repo: REPO, base_model_label: "E2E Tiny 1B", source_model: "gpt-5-mini", goal: "cheaper", created_by: customerId, status: "requested" }))[0].id as string;
    await svc("POST", "own_model_events", { request_id: id, org_id: org, to_status: "requested", actor_kind: "customer" });
    await signIn(page);
    await page.goto(`/own-models/${id}`);
    await expect(page.getByTestId("paid-line")).toHaveText("Not charged (the customer has not accepted a price).");
    // a mistake is explained inside the dialog; nothing is sent
    await page.getByRole("button", { name: "Send a price" }).click();
    const dlg = page.getByRole("dialog", { name: "Price for e2e-om-pay" });
    await dlg.getByLabel("Training price, USD (charged once)").fill("");
    await dlg.getByRole("button", { name: "Send price" }).click();
    await expect(dlg).toContainText("Fill in the training price and both token prices with numbers.");
    await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "quote dialog");
    await dlg.getByLabel("Training price, USD (charged once)").fill("25");
    await dlg.getByLabel("Input, USD per 1M tokens").fill("0.4");
    await dlg.getByLabel("Output, USD per 1M tokens").fill("1.2");
    await dlg.getByLabel("Note for the customer (optional)").fill("Fixed price.");
    await dlg.getByRole("button", { name: "Send price" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Waiting for the customer");
    const q = (await rows(`own_model_requests?id=eq.${id}&select=status,train_price_usd,quote_note,charged_micro`))[0] as { status: string; train_price_usd: number; quote_note: string; charged_micro: number | null };
    expect(q).toMatchObject({ status: "quoted", quote_note: "Fixed price.", charged_micro: null });
    expect(Number(q.train_price_usd)).toBe(25);
    expect(await balance()).toBe(100_000_000);
    // the customer accepts (a real customer session): the price is charged
    const token = await customerToken();
    const acc = await fetch(`${SB}/rest/v1/rpc/own_model_accept_quote`, { method: "POST", headers: { apikey: PUB, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ p_request: id }) });
    expect(acc.status).toBe(200);
    expect(await balance()).toBe(75_000_000);
    await page.reload();
    await expect(page.getByTestId("request-status")).toHaveText("Ready to train");
    await expect(page.getByTestId("paid-line")).toHaveText("Charged $25.00 (held until the model is live).");
    await expect(page.getByRole("button", { name: "Send a price" })).toHaveCount(0);
    await page.getByRole("button", { name: "Start training" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Training");
    await expect(page.getByTestId("history")).toContainText("Operator: Training");
    // marking it failed needs a reason, says it refunds, and refunds once
    await page.getByRole("button", { name: "Mark as failed" }).click();
    const fail = page.getByRole("dialog", { name: "Mark as failed: e2e-om-pay" });
    await expect(fail).toContainText("the whole training price goes back to their credit now");
    await expect(fail.getByRole("button", { name: "Mark as failed" })).toBeDisabled();
    await fail.getByLabel("Reason (the customer reads this)").fill("The GPU ran out of memory.");
    await fail.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "fail dialog");
    await fail.getByRole("button", { name: "Mark as failed" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Failed");
    await expect(page.getByTestId("paid-line")).toHaveText("Charged $25.00, refunded $25.00.");
    await expect(page.getByTestId("history")).toContainText("The GPU ran out of memory.");
    expect(await balance()).toBe(100_000_000);
    await expect(page.getByTestId("operator-actions")).toHaveCount(0);
    const lines = (await rows(`credit_ledger?org_id=eq.${org}&idem=in.(train:${id},train_refund:${id})&select=kind,amount_micro&order=id`)) as { kind: string; amount_micro: number }[];
    expect(lines.map((l) => [l.kind, Number(l.amount_micro)])).toEqual([["training", -25_000_000], ["training_refund", 25_000_000]]);
    await axeClean(page, "failed request");
  });

  test("the operator delivers a trained model to a self-hosted server, switches it on with Go live, and retires it", async ({ page }) => {
    await setBalance(100_000_000);
    const id = (await svc("POST", "own_model_requests", { org_id: org, project_id: project, name: "e2e-om-deliver", dataset_id: dataset, dataset_name: "e2e-om-set", dataset_version: 1, train_examples: 2, held_out_examples: 1,
      base_model_id: base, base_model_repo: REPO, base_model_label: "E2E Tiny 1B", source_model: "gpt-5-mini", goal: "cheaper", created_by: customerId, status: "training",
      train_price_usd: 10, input_price_per_1m: 0.4, output_price_per_1m: 1.2, charged_micro: 0 }))[0].id as string;
    await svc("POST", "own_model_events", { request_id: id, org_id: org, to_status: "requested", actor_kind: "customer" });
    const model = async () => (await rows(`models?owner_org_id=eq.${org}&public_name=eq.e2e-om-deliver-v1&select=enabled,released,fallback_model,family`))[0] as { enabled: boolean; released: boolean; fallback_model: string } | undefined;
    await signIn(page);
    await page.goto(`/own-models/${id}`);
    await expect(page.getByRole("button", { name: "Go live" })).toHaveCount(0);
    await page.getByRole("button", { name: "Deliver the model" }).click();
    const dlg = page.getByRole("dialog", { name: "Deliver e2e-om-deliver" });
    await expect(dlg).toContainText("e2e-om-deliver-v1");
    await expect(dlg.getByLabel("Name the server uses for this model")).toHaveValue("e2e-om-deliver-v1");
    // a mistake is explained inside the dialog; nothing is created
    await dlg.getByLabel("Name the server uses for this model").fill("has space");
    await dlg.getByRole("button", { name: "Deliver", exact: true }).click();
    await expect(dlg).toContainText("Enter the name your server uses for this model");
    expect(await model()).toBeUndefined();
    await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "deliver dialog");
    await dlg.getByLabel("Name the server uses for this model").fill("e2e-om-deliver-v1");
    await dlg.getByRole("combobox", { name: "Self-hosted server" }).click();
    await page.getByRole("option", { name: /E2E vLLM server/ }).click();
    await dlg.getByRole("button", { name: "Deliver", exact: true }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Delivered");
    await expect(page.getByTestId("model-line")).toContainText("e2e-om-deliver-v1 on the server as e2e-om-deliver-v1");
    expect(await model()).toMatchObject({ enabled: true, released: false, fallback_model: "gpt-5-mini" });
    const route = (await rows(`model_routes?provider=eq.selfhost-e2e-om&select=provider_model_id,input_price,output_price,enabled`)) as { provider_model_id: string; input_price: number; output_price: number }[];
    expect(route.map((r) => [r.provider_model_id, Number(r.input_price), Number(r.output_price)])).toEqual([["e2e-om-deliver-v1", 0.4, 1.2]]);
    await expect(page.getByRole("button", { name: "Deliver the model" })).toHaveCount(0);
    // the shadow test: the operator sees it and sets how much is replayed; a mistake is explained inside the dialog
    await expect(page.getByTestId("shadow-line")).toContainText("Nothing replayed yet (2% of gpt-5-mini requests, up to 100 a day).");
    await page.getByRole("button", { name: "Shadow test settings" }).click();
    const shd = page.getByRole("dialog", { name: "Shadow test settings" });
    await expect(shd.getByRole("switch", { name: "Shadow test" })).toHaveAttribute("aria-checked", "true");
    await shd.getByLabel("Share of requests to replay, in percent").fill("0");
    await shd.getByRole("button", { name: "Save" }).click();
    await expect(shd).toContainText("a percent above 0 and at most 100");
    await shd.getByLabel("Share of requests to replay, in percent").fill("10");
    await shd.getByLabel("Most replays a day").fill("20");
    await shd.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "shadow dialog");
    await shd.getByRole("button", { name: "Save" }).click();
    await expect(shd).toBeHidden();
    await expect(page.getByTestId("shadow-line")).toContainText("Nothing replayed yet (10% of gpt-5-mini requests, up to 20 a day).");
    expect((await rows(`own_model_requests?id=eq.${id}&select=shadow_enabled,shadow_rate,shadow_daily_cap`))[0]).toMatchObject({ shadow_enabled: true, shadow_daily_cap: 20 });
    // the quality check decides: no passing check, no Go live; the operator can release it by hand with a written reason
    await expect(page.getByTestId("gate")).toBeVisible();
    await expect(page.getByTestId("gate-status")).toHaveAttribute("data-status", /pending|error/);
    await expect(page.getByRole("button", { name: "Go live", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Release without a passing check" }).click();
    const rel = page.getByRole("dialog", { name: "Release e2e-om-deliver without a passing check?" });
    await rel.getByLabel("Reason (at least 10 characters)").fill("short");
    await rel.getByRole("button", { name: "Release and go live" }).click();
    await expect(rel).toContainText("at least 10 characters");   // the error is inside the dialog
    expect((await model())!.released).toBe(false);
    await rel.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "release dialog");
    await rel.getByLabel("Reason (at least 10 characters)").fill("tested by hand on the customer's real prompts");
    await rel.getByRole("button", { name: "Release and go live" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Live");
    expect(await model()).toMatchObject({ enabled: true, released: true });
    await expect(page.getByTestId("gate-override")).toContainText("tested by hand on the customer's real prompts");
    const audit = (await rows(`audit_log?action=eq.own_model.gate_overridden&target_id=eq.${id}&select=metadata`)) as { metadata: { reason: string } }[];
    expect(audit).toHaveLength(1);

    // the rollout (F15): the customer starts it; the operator sees it and can stop it. What the customer's page does is covered by the customer app's spec; here the rows are made directly.
    const line = page.getByTestId("rollout-line");
    await expect(line).toContainText("No requests for gpt-5-mini are sent to e2e-om-deliver-v1 by rule");
    await expect(page.getByRole("button", { name: "Stop the rollout" })).toHaveCount(0);
    const startRollout = async (pct: number) => {
      const rule = (await svc("POST", "model_rules", { org_id: org, scope: "project", scope_id: project, pattern: "gpt-5-mini", action: "model", target: "e2e-om-deliver-v1", priority: 100, split_pct: pct }))[0].id as string;
      return (await svc("POST", "canary_trials", { org_id: org, project_id: project, rule_id: rule, requested: "gpt-5-mini", current_model: "gpt-5-mini", candidate: "e2e-om-deliver-v1", split_pct: pct }))[0].id as string;
    };
    const trial1 = await startRollout(25);
    await page.reload();
    await expect(line).toContainText("25% of the requests for gpt-5-mini go to e2e-om-deliver-v1");
    await page.getByRole("button", { name: "Stop the rollout" }).click();
    const stop = page.getByRole("dialog", { name: "Stop the rollout of e2e-om-deliver?" });
    await stop.getByLabel("Note for the customer's records (optional, at most 300 characters)").fill("x".repeat(301));
    await stop.getByRole("button", { name: "Stop the rollout" }).click();
    await expect(stop).toContainText("at most 300 characters");   // the error is inside the dialog
    expect(await rows(`model_rules?org_id=eq.${org}&target=eq.e2e-om-deliver-v1&select=id`)).toHaveLength(1);
    await stop.getByLabel("Note for the customer's records (optional, at most 300 characters)").fill("the answers drifted");
    await stop.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await axeClean(page, "stop rollout dialog");
    await stop.getByRole("button", { name: "Stop the rollout" }).click();
    await expect(stop).toBeHidden();
    await expect(line).toContainText("No requests for gpt-5-mini are sent to e2e-om-deliver-v1 by rule");
    expect(await rows(`model_rules?org_id=eq.${org}&target=eq.e2e-om-deliver-v1&select=id`)).toHaveLength(0);
    expect((await rows(`canary_trials?id=eq.${trial1}&select=status,note`))[0]).toMatchObject({ status: "discarded", note: "Stopped by the operator: the answers drifted" });
    expect(await rows(`audit_log?action=eq.own_model.rollout_stopped&target_id=eq.${id}&select=id`)).toHaveLength(1);
    await expect(page.getByRole("button", { name: "Stop the rollout" })).toHaveCount(0);
    const trial2 = await startRollout(5);   // left in place: retiring the model removes it by itself
    await page.reload();
    await expect(line).toContainText("5% of the requests");
    await axeClean(page, "request page with a rollout");

    await page.getByRole("button", { name: "Retire" }).click();
    const ret = page.getByRole("dialog", { name: "Retire: e2e-om-deliver" });
    await expect(ret.getByRole("button", { name: "Retire" })).toBeDisabled();
    await ret.getByLabel("Reason (the customer reads this)").fill("replaced by v2");
    await ret.getByRole("button", { name: "Retire" }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Retired");
    expect((await model())!.enabled).toBe(false);
    expect(await rows(`model_rules?org_id=eq.${org}&target=eq.e2e-om-deliver-v1&select=id`)).toHaveLength(0);   // retiring removed the rollout in the same step
    expect((await rows(`canary_trials?id=eq.${trial2}&select=status,note`))[0]).toMatchObject({ status: "discarded" });
    await expect(page.getByTestId("history")).toContainText("replaced by v2");
    await axeClean(page, "retired request");
  });

  test("a new version: the queue and the page tell version 2 from version 1; delivering it makes its own model and its check also runs version 1", async ({ page }) => {
    const v1model = (await svc("POST", "models", { public_name: "e2e-ver-v1", owner_org_id: org, display_name: "e2e-ver-v1", family: "x", capabilities: { chat: true, streaming: true }, kind: "chat", context_length: 8192, enabled: true, released: true, fallback_model: "gpt-5-mini" }))[0].id as string;
    const common = { org_id: org, project_id: project, name: "e2e-ver", dataset_id: dataset, dataset_name: "e2e-om-set", dataset_version: 1, train_examples: 2, held_out_examples: 1, base_model_id: base, base_model_repo: REPO, base_model_label: "E2E Tiny 1B",
      source_model: "gpt-5-mini", goal: "cheaper", created_by: customerId, train_price_usd: 10, input_price_per_1m: 0.4, output_price_per_1m: 1.2, charged_micro: 0 };
    const v1 = (await svc("POST", "own_model_requests", { ...common, version: 1, status: "live", model_id: v1model }))[0].id as string;
    const v2 = (await svc("POST", "own_model_requests", { ...common, version: 2, parent_id: v1, status: "training" }))[0].id as string;
    await svc("POST", "own_model_events", { request_id: v2, org_id: org, to_status: "requested", actor_kind: "customer" });
    await signIn(page);
    await page.goto("/own-models");
    await expect(page.getByRole("link", { name: "e2e-ver (version 2)" })).toBeVisible();
    await expect(page.getByRole("link", { name: "e2e-ver", exact: true })).toBeVisible();
    await page.goto(`/own-models/${v2}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("e2e-ver (version 2)");
    const versions = page.getByTestId("versions");
    await expect(versions.getByTestId("version")).toHaveCount(2);
    await expect(versions.locator('[data-version="1"]')).toContainText("e2e-ver-v1");
    await expect(versions.locator('[data-version="1"]')).toContainText("Live");
    await expect(versions.locator('[data-version="2"]')).toContainText("e2e-ver version 2");
    await page.getByRole("button", { name: "Deliver the model" }).click();
    const dlg = page.getByRole("dialog", { name: "Deliver e2e-ver" });
    await expect(dlg).toContainText("e2e-ver-v2");                                        // the model it creates is version 2
    await expect(dlg.getByLabel("Name the server uses for this model")).toHaveValue("e2e-ver-v2");
    await dlg.getByRole("combobox", { name: "Self-hosted server" }).click();
    await page.getByRole("option", { name: /E2E vLLM server/ }).click();
    await dlg.getByRole("button", { name: "Deliver", exact: true }).click();
    await expect(page.getByTestId("request-status")).toHaveText("Delivered");
    await expect(page.getByTestId("model-line")).toContainText("e2e-ver-v2 on the server as e2e-ver-v2");
    expect((await rows(`models?owner_org_id=eq.${org}&public_name=eq.e2e-ver-v2&select=enabled,released,fallback_model`))[0]).toMatchObject({ enabled: true, released: false, fallback_model: "gpt-5-mini" });
    expect((await rows(`models?owner_org_id=eq.${org}&public_name=eq.e2e-ver-v1&select=enabled,released`))[0]).toMatchObject({ enabled: true, released: true });   // version 1 keeps answering
    const run = (await rows(`eval_runs?project_id=eq.${project}&name=eq.${encodeURIComponent("Quality check: e2e-ver-v2")}&select=candidates`))[0] as { candidates: string[] };
    expect(run.candidates).toEqual(["e2e-ver-v2", "gpt-5-mini", "e2e-ver-v1"]);          // the check also runs the live version 1
    await expect(versions.locator('[data-version="2"]')).toContainText("e2e-ver-v2");
    await axeClean(page, "request page with two versions");
  });
});
