import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";

// M7: CSV export of the security events and of the audit log (owners and admins only, this organization only, formulas defused), and the audit retention
// setting. Real database and ClickHouse, real sign-in.
const OWNER = "export-owner-e2e@gateway.local";
const DEV = "export-dev-e2e@gateway.local";
const ORG_COOKIE = "gw_org";
const OTHER_ORG = "00000000-0000-0000-0000-00000000e7e7";
let orgId = "";
let projectId = "";
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString().replace("T", " ").replace("Z", "");

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}
async function cleanup() {
  for (const e of ["export-owner-e2e@", "export-dev-e2e@"]) for (const id of await listUserIds(e)) await deleteUserAndPersonalOrgs(id);
  if (orgId) await chExec(`ALTER TABLE gateway.security_events DELETE WHERE org_id IN ('${orgId}','${OTHER_ORG}') SETTINGS mutations_sync = 2`).catch(() => {});
}
const csvLines = (t: string) => t.split("\r\n").filter(Boolean);

test.describe.serial("exports and audit retention", () => {
  test.beforeAll(async () => {
    test.skip(!(await chUp()), "ClickHouse is not running (make ch-up)");
    await cleanup();
    const uid = await ensureUser(OWNER);
    orgId = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
    projectId = (await insertRows("projects", { org_id: orgId, name: "Export project" }))[0].id as string;
    const dev = await ensureUser(DEV);
    await insertRows("org_members", { org_id: orgId, user_id: dev, role: "developer" });
    const ev = (o: Record<string, unknown>) => JSON.stringify({ created_at: ago(30), org_id: orgId, project_id: projectId, key_id: "k1", api: "chat", model: "gpt-x", source: "rules", stage: "in", count: 1, score: 1, ...o });
    await chExec("INSERT INTO gateway.security_events SETTINGS date_time_input_format='best_effort' FORMAT JSONEachRow", [
      ev({ request_id: "ex-1", guardrail: "pii", label: "email", action: "mask", end_user_id: "=HYPERLINK(\"http://evil.example\",\"x\")" }),
      ev({ request_id: "ex-2", guardrail: "secrets", label: "secret", action: "block", count: 3 }),
      ev({ request_id: "ex-old", guardrail: "pii", label: "email", action: "flag", created_at: ago(60 * 24 * 20) }), // 20 days ago
      ev({ request_id: "ex-other", guardrail: "pii", label: "email", action: "flag", org_id: OTHER_ORG }),
    ].join("\n"));
  });
  test.afterAll(cleanup);

  test("security events: an owner downloads the filter's rows, this organization only, formulas defused", async ({ page }) => {
    await signIn(page, OWNER);
    await page.goto("/security/events?days=7");
    const link = page.getByRole("link", { name: "Export CSV" });
    await expect(link).toHaveAttribute("href", "/security/events/export?days=7&scope=org");
    const res = await page.request.get("/security/events/export?days=7&scope=org");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/csv");
    expect(res.headers()["content-disposition"]).toMatch(/attachment; filename="security-events-\d{4}-\d{2}-\d{2}\.csv"/);
    expect(res.headers()["cache-control"]).toBe("no-store");
    const lines = csvLines(await res.text());
    expect(lines[0]).toBe("time_utc,request_id,project_id,key_id,end_user_id,api,model,guardrail,label,source,action,stage,count,score,chunk_hash");
    expect(lines).toHaveLength(3); // header + ex-1 + ex-2: not the 20-day-old one, not the other organization's
    const text = lines.join("\n");
    expect(text).toContain("ex-1");
    expect(text).toContain("ex-2");
    expect(text).not.toContain("ex-old");
    expect(text).not.toContain("ex-other");
    expect(text).toContain("'=HYPERLINK"); // the customer-controlled end user id cannot run as a formula
    expect(lines.every((l) => !/(^|,)=/.test(l))).toBe(true);
    // 30 days brings the older one in
    const r30 = await page.request.get("/security/events/export?days=30");
    expect(csvLines(await r30.text())).toHaveLength(4);
    // an absurd filter falls back to the default instead of failing
    expect((await page.request.get("/security/events/export?days=abc&scope=zzz")).status()).toBe(200);
  });

  test("audit log: an owner downloads it; plain words, with who and what", async ({ page }) => {
    await signIn(page, OWNER);
    await page.goto("/audit");
    await expect(page.getByRole("link", { name: "Export CSV" })).toHaveAttribute("href", /^\/audit\/export/);
    const res = await page.request.get("/audit/export?days=30&auto=1");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-disposition"]).toMatch(/audit-log-\d{4}-\d{2}-\d{2}\.csv/);
    const lines = csvLines(await res.text());
    expect(lines[0]).toBe("time_utc,who,what,details,action,area,target_id");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join("\n")).toContain("Created a project"); // the project this test made
    expect(lines.join("\n")).not.toContain("00000000-0000-0000-0000-00000000e7e7");
  });

  test("a developer is refused both downloads", async ({ page }) => {
    await signIn(page, DEV);
    await page.context().addCookies([{ name: ORG_COOKIE, value: orgId, url: "http://localhost:3000" }]); // work in the organization where this person is only a developer
    expect((await page.request.get("/security/events/export?days=7")).status()).toBe(403);
    expect((await page.request.get("/audit/export")).status()).toBe(403);
  });

  test("signed out: nothing is downloaded", async ({ request }) => {
    for (const u of ["/security/events/export", "/audit/export"]) {
      const r = await request.get(u, { maxRedirects: 0 });
      expect(r.status(), u).not.toBe(200);
    }
  });

  test("audit retention: set it in Settings, the database keeps it, a bad number is explained", async ({ page }) => {
    await signIn(page, OWNER);
    await page.goto("/settings");
    await expect(page.getByText("Audit log retention", { exact: true })).toBeVisible();
    const input = page.getByLabel("Keep the audit log for (days, 90-3650)");
    await expect(input).toHaveValue("365");
    await input.fill("50");
    await input.locator("xpath=ancestor::form").getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("whole number of days from 90 to 3650")).toBeVisible();
    await input.fill("120");
    await input.locator("xpath=ancestor::form").getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Entries older than that are removed by the daily job.")).toBeVisible();
    expect(((await rows(`orgs?id=eq.${orgId}&select=audit_retention_days`))[0] as { audit_retention_days: number }).audit_retention_days).toBe(120);
    await page.reload();
    await expect(page.getByLabel("Keep the audit log for (days, 90-3650)")).toHaveValue("120");
  });
});
