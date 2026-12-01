import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Alerts UI e2e";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
let orgId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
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

test.describe.serial("alerts page", () => {
  test.beforeAll(async () => {
    await ensureUser(OWNER);
    await deleteOrgsNamed(ORG);
  });
  test.afterAll(async () => { await deleteOrgsNamed(ORG); });

  test("setup: a new org starts with the five default rules", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill(OWNER);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL("http://localhost:3000/");
    await page.getByRole("link", { name: "+ New organization" }).click();
    await page.getByLabel("Organization name").fill(ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await expect(page).toHaveURL(/\/projects/);
    orgId = ((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`))[0] as { id: string }).id;
    const rules = (await rows(`alert_rules?org_id=eq.${orgId}&select=type`)) as { type: string }[];
    expect(rules.map((r) => r.type).sort()).toEqual(["budget", "error_rate", "latency", "provider_outage", "spend_anomaly"]);
    // the dev alert worker also evaluates this org's default "provider outage" rule against the REAL platform status, which can be
    // red after other tests: switch it off and clear anything it fired so these tests only see the alerts they seed
    await svc("PATCH", `alert_rules?org_id=eq.${orgId}&type=eq.provider_outage`, { enabled: false });
    await svc("DELETE", `alerts?org_id=eq.${orgId}`);
  });

  test("alert history shows firing and resolved alerts, the nav badge counts firing ones", async ({ page }) => {
    const rule = (await rows(`alert_rules?org_id=eq.${orgId}&type=eq.error_rate&select=id`))[0] as { id: string };
    const rule2 = (await rows(`alert_rules?org_id=eq.${orgId}&type=eq.latency&select=id`))[0] as { id: string };
    await svc("POST", "alerts", [
      { org_id: orgId, rule_id: rule.id, type: "error_rate", severity: "critical", title: "Error rate 33.3% (20 of 60 requests failed) in the last 5 minutes", details: { requests: 60, server_errors: 20 }, resolved_at: null },
      { org_id: orgId, rule_id: rule2.id, type: "latency", severity: "warning", title: "Latency p95 12000 ms is above the 10000 ms target", details: { p95_ms: 12000 }, resolved_at: new Date().toISOString() },
    ]);
    await signInToOrg(page);
    await page.getByRole("link", { name: /^Alerts/ }).click();
    await expect(page.getByRole("heading", { name: "Alerts" })).toBeVisible();
    await expect(page.getByText("1 alert is firing now.")).toBeVisible();
    await expect(page.getByLabel("1 alerts firing")).toBeVisible(); // sidebar badge
    const firing = page.getByRole("row").filter({ hasText: "Error rate 33.3%" });
    await expect(firing).toContainText("Firing");
    await expect(firing).toContainText("critical");
    await expect(page.getByRole("row").filter({ hasText: "Latency p95 12000" })).toContainText("Resolved");
    await firing.click();
    await expect(page.getByRole("dialog")).toContainText("server_errors");
    await expect(page.getByRole("dialog")).toContainText("Error rate above 5% for 5 minutes"); // the rule's name
    await page.keyboard.press("Escape");
  });

  test("rules: toggle, edit with validation, create, delete", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/alerts");
    await page.getByRole("tab", { name: "Rules" }).click();
    await expect(page.getByRole("row").filter({ hasText: "Error rate above 5%" })).toContainText("server errors > 5%");
    // toggle
    await page.getByRole("row").filter({ hasText: "Latency p95 above 10 s" }).getByRole("switch").click();
    await expect.poll(async () => ((await rows(`alert_rules?org_id=eq.${orgId}&type=eq.latency&select=enabled`))[0] as { enabled: boolean }).enabled).toBe(false);
    // edit: invalid value is explained, valid one is saved
    await page.getByRole("row").filter({ hasText: "Error rate above 5%" }).getByRole("button", { name: "Edit" }).click();
    await page.getByRole("dialog").getByLabel("Server-error rate above (%)").fill("500");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByRole("dialog").getByRole("alert").filter({ hasText: /between 0.1 and 100/ })).toBeVisible();
    await page.getByRole("dialog").getByLabel("Server-error rate above (%)").fill("2.5");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByText(/Rule saved/)).toBeVisible();
    const p = ((await rows(`alert_rules?org_id=eq.${orgId}&type=eq.error_rate&select=params`))[0] as { params: { threshold_pct: number } }).params;
    expect(p.threshold_pct).toBe(2.5);
    // create a scoped spend rule, then delete it
    await page.getByRole("button", { name: "New rule" }).click();
    await page.getByRole("dialog").getByLabel("Name").fill("Night spend spike");
    await page.getByRole("dialog").getByRole("combobox", { name: /Rule type/ }).click();
    await page.getByRole("option", { name: "Spend anomaly" }).click();
    await page.getByRole("dialog").getByLabel("Ignore hourly spend below (USD)").fill("2");
    await page.getByRole("button", { name: "Save rule" }).click();
    const err = page.getByRole("dialog").getByRole("alert").filter({ hasText: /\S/ });
    if (await err.count()) console.log("DLGERR", await err.first().innerText());
    await expect(page.getByRole("dialog")).toHaveCount(0); // the dialog closes only after a successful save
    const made = (await rows(`alert_rules?org_id=eq.${orgId}&name=eq.Night%20spend%20spike&select=type,params`)) as { type: string; params: { min_hourly_usd: number; multiplier: number } }[];
    expect(made).toHaveLength(1);
    expect(made[0].type).toBe("spend_anomaly");
    expect(made[0].params.min_hourly_usd).toBe(2);
    await page.getByRole("row").filter({ hasText: "Night spend spike" }).getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText(/Rule deleted/)).toBeVisible();
    expect(await rows(`alert_rules?org_id=eq.${orgId}&name=eq.Night%20spend%20spike&select=id`)).toHaveLength(0);
  });

  test("a security spike rule: created with validation, shown in plain words, edited", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/alerts");
    await page.getByRole("tab", { name: "Rules" }).click();
    await page.getByRole("button", { name: "New rule" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name").fill("Refusals surge");
    await dlg.getByRole("combobox", { name: /Rule type/ }).click();
    await page.getByRole("option", { name: "Security spike" }).click();
    await expect(dlg.getByLabel("Only this model (optional)")).toHaveCount(0); // refused requests have no model filter
    await dlg.getByLabel("Alert when refused requests are more than this many times the usual").fill("1");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /Multiplier must be a number between 1.5 and 1000/ })).toBeVisible();
    await dlg.getByLabel("Alert when refused requests are more than this many times the usual").fill("4");
    await dlg.getByLabel("Over the last (minutes)").fill("2");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /Window \(minutes\) must be a whole number between 5 and 240/ })).toBeVisible();
    await dlg.getByLabel("Over the last (minutes)").fill("30");
    await dlg.getByLabel("Only with at least this many refused requests").fill("8");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const made = (await rows(`alert_rules?org_id=eq.${orgId}&name=eq.Refusals%20surge&select=type,params`)) as { type: string; params: Record<string, number> }[];
    expect(made).toHaveLength(1);
    expect(made[0].type).toBe("security_spike");
    expect(made[0].params).toEqual({ multiplier: 4, min_blocked: 8, window_minutes: 30 });
    const row = page.getByRole("row").filter({ hasText: "Refusals surge" });
    await expect(row).toContainText("refused requests > 4x the usual for this time of day over 30 min (at least 8 refused)");
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("dialog").getByLabel("Over the last (minutes)")).toHaveValue("30"); // the saved values come back
    await page.getByRole("dialog").getByLabel("Over the last (minutes)").fill("60");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect.poll(async () => ((await rows(`alert_rules?org_id=eq.${orgId}&name=eq.Refusals%20surge&select=params`))[0] as { params: { window_minutes: number } }).params.window_minutes).toBe(60);
    await row.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText(/Rule deleted/)).toBeVisible();
  });

  test("a security checks not running rule: created with validation, shown in plain words, edited", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/alerts");
    await page.getByRole("tab", { name: "Rules" }).click();
    await page.getByRole("button", { name: "New rule" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name").fill("Checks stopped");
    await dlg.getByRole("combobox", { name: /Rule type/ }).click();
    await page.getByRole("option", { name: "Security checks not running" }).click();
    await expect(dlg.getByLabel("Only this model (optional)")).toHaveCount(0);
    await dlg.getByLabel("Alert when more than this percent of requests could not be checked").fill("0");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /Unchecked share \(%\) must be a number between 1 and 100/ })).toBeVisible();
    await dlg.getByLabel("Alert when more than this percent of requests could not be checked").fill("25");
    await dlg.getByLabel("Over the last (minutes)").fill("3");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /Window \(minutes\) must be a whole number between 5 and 240/ })).toBeVisible();
    await dlg.getByLabel("Over the last (minutes)").fill("30");
    await dlg.getByLabel("Only with at least this many requests that needed a check").fill("12");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const made = (await rows(`alert_rules?org_id=eq.${orgId}&name=eq.Checks%20stopped&select=type,params`)) as { type: string; params: Record<string, number> }[];
    expect(made).toHaveLength(1);
    expect(made[0].type).toBe("security_unchecked");
    expect(made[0].params).toEqual({ max_unchecked_pct: 25, window_minutes: 30, min_requests: 12 });
    const row = page.getByRole("row").filter({ hasText: "Checks stopped" });
    await expect(row).toContainText("more than 25% of the requests that needed a model security check could not be checked, over 30 min (at least 12 requests)");
    await row.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("dialog").getByLabel("Over the last (minutes)")).toHaveValue("30");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await row.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText(/Rule deleted/)).toBeVisible();
  });

  test("channels: add webhook and email, validation, signing secret, attach to a rule, delete", async ({ page }) => {
    await signInToOrg(page);
    await page.goto("/alerts");
    await page.getByRole("tab", { name: "Channels" }).click();
    await page.getByLabel("Name").fill("Ops webhook");
    await page.getByLabel("URL").fill("http://insecure.example.com/hook");
    await page.getByRole("button", { name: "Add channel" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /https/ })).toBeVisible();
    await page.getByLabel("URL").fill("https://hooks.example.com/alerts/secret-path");
    await page.getByRole("button", { name: "Add channel" }).click();
    await expect(page.getByText("Channel saved.")).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: "Ops webhook" });
    await expect(row).toContainText("https://hooks.example.com/…"); // the secret path is not shown in the list
    await expect(row).not.toContainText("secret-path");
    await row.getByRole("button", { name: "Signing secret" }).click();
    const secret = await page.getByRole("dialog").getByRole("textbox", { name: "Signing secret" }).inputValue();
    expect(secret).toMatch(/^[0-9a-f]{48}$/);
    await page.keyboard.press("Escape");
    // an email channel
    await page.getByRole("combobox", { name: /Channel type/ }).click();
    await page.getByRole("option", { name: "Email" }).click();
    await page.getByLabel("Name").fill("On-call");
    await page.getByLabel("Email address").fill("oncall@example.com");
    await page.getByRole("button", { name: "Add channel" }).click();
    await expect(page.getByText(/Email is delivered only when the server has SMTP/)).toBeVisible();
    // attach both to the error-rate rule
    await page.getByRole("tab", { name: "Rules" }).click();
    await page.getByRole("row").filter({ hasText: "Error rate above 5%" }).getByRole("button", { name: "Edit" }).click();
    await page.getByRole("dialog").getByRole("button", { name: /Notify these channels/ }).click();
    await page.getByRole("option", { name: /Ops webhook/ }).click();
    await page.getByRole("option", { name: /On-call/ }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save rule" }).click();
    await expect(page.getByText(/Rule saved/)).toBeVisible();
    const r = ((await rows(`alert_rules?org_id=eq.${orgId}&type=eq.error_rate&select=channel_ids`))[0] as { channel_ids: string[] }).channel_ids;
    expect(r).toHaveLength(2);
    await expect(page.getByRole("row").filter({ hasText: "Error rate above 5%" })).toContainText("2 channels");
    // delete the webhook: the rule keeps the other channel
    await page.getByRole("tab", { name: "Channels" }).click();
    await page.getByRole("row").filter({ hasText: "Ops webhook" }).getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Channel deleted.")).toBeVisible();
    expect(await rows(`alert_channels?org_id=eq.${orgId}&select=id`)).toHaveLength(1);
  });
});
