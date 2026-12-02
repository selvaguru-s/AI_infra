import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";

// Phase 4 G3: the Security page. An owner sets the organization's baseline and a project's own settings; the database merges them so a
// project is never weaker than the baseline. Real database, real sign-in. Every guardrail has a working check; topic and keyword rules (G13a) are covered by their own test.
const OWNER = "security-owner-e2e@gateway.local";
let orgId = "";
let projectId = "";

async function signIn(page: Page, theme: "light" | "dark" = "light") {
  await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}
async function cleanup() { for (const id of await listUserIds("security-owner-e2e@")) await deleteUserAndPersonalOrgs(id); }
const axeSerious = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} ${v.nodes[0]?.target?.join(" ")}`);
};
const stored = async (table: string, key: string, id: string) =>
  ((await rows(`${table}?${key}=eq.${id}&select=policy`))[0] as { policy: { guardrails?: Record<string, { mode: string }>; streaming?: { hold_back?: boolean } } } | undefined)?.policy;
const effective = async () => ((await rows(`projects?id=eq.${projectId}&select=effective_security_policy`))[0] as { effective_security_policy: { guardrails: Record<string, { mode: string; fail: string }> } | null }).effective_security_policy;

test.describe.serial("security page", () => {
  test.beforeAll(async () => {
    await cleanup();
    const uid = await ensureUser(OWNER); // the sign-up trigger gives the user a personal organization
    orgId = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
    projectId = (await insertRows("projects", { org_id: orgId, name: "Sec project" }))[0].id as string;
  });
  test.afterAll(cleanup);

  test("an owner sets the baseline and a project's rules; the database keeps the project from going below the baseline", async ({ page }) => {
    await signIn(page);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Security", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Security");
    const org = page.getByTestId("policy-org");
    const proj = page.getByTestId("policy-project");
    await expect(org).toContainText("Organization baseline");
    await expect(proj).toContainText("This project: Sec project");
    await expect(page.getByTestId("summary-org")).toHaveText("No guardrail is on.");
    // every guardrail of the catalog has a working check now (G11): none says "Not active yet"
    for (const id of ["secrets", "pii", "injection", "harm", "tool_abuse", "prompt_leak", "exfiltration"]) await expect(org.getByTestId("guardrail-" + id)).not.toContainText("Not active yet");
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled();

    // baseline: injection on, then "Refuse the request"; personal data on (stays "Watch only")
    const inj = org.getByRole("switch", { name: "Prompt injection: on or off" });
    await inj.click();
    await expect(inj).toHaveAttribute("aria-checked", "true");
    await expect(org.getByTestId("guardrail-injection").getByText("On", { exact: true })).toBeVisible();
    await org.getByRole("combobox", { name: "Prompt injection: what to do" }).click();
    await page.getByRole("option", { name: "Refuse the request" }).click();
    await expect(org.getByTestId("note-injection")).toContainText("wait for the check"); // honest about the waiting time of refusing
    await org.getByRole("switch", { name: "Personal data: on or off" }).click();
    // personal data has a working check (G4): no "Not active yet", and the card says honestly what it can miss
    await expect(org.getByTestId("guardrail-pii")).not.toContainText("Not active yet");
    await expect(org.getByTestId("note-pii")).toContainText("patterns and checksums");
    // the agent guardrails say honestly what they cannot do
    await org.getByRole("switch", { name: "Dangerous tool calls: on or off" }).click();
    await expect(org.getByTestId("note-tool_abuse")).toContainText("cannot tell an attack from a tool");
    await org.getByRole("switch", { name: "Dangerous tool calls: on or off" }).click();
    await expect(org.getByRole("button", { name: "Save" })).toBeEnabled();
    await org.getByRole("button", { name: "Save" }).click();
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled(); // only a successful save makes the stored policy equal the draft
    await expect(page.getByTestId("summary-org")).toHaveText("2 guardrails on (watch only 1, refuse the request 1).");
    const s1 = await stored("org_security_policies", "org_id", orgId);
    expect(s1?.guardrails?.injection?.mode).toBe("block");
    expect(s1?.guardrails?.pii?.mode).toBe("flag");

    // a reload shows the same (it comes from the database), and the project card now explains what the organization does
    await page.reload();
    await expect(page.getByTestId("summary-org")).toHaveText("2 guardrails on (watch only 1, refuse the request 1).");
    await expect(proj.getByTestId("why-injection")).toHaveText("Switched on by your organization: refuse the request.");

    // the project tries to be LOOSER: injection on but only "Watch only"; the effective setting stays "block"
    const pinj = proj.getByRole("switch", { name: "Prompt injection: on or off" });
    await pinj.click();
    await proj.getByRole("combobox", { name: "Prompt injection: what to do" }).click();
    await page.getByRole("option", { name: "Watch only" }).click();
    await expect(proj.getByTestId("why-injection")).toContainText("Raised to “refuse the request” because your organization requires at least that.");
    // and stricter: harmful content refused
    await proj.getByRole("switch", { name: "Harmful content: on or off" }).click();
    await proj.getByRole("combobox", { name: "Harmful content: what to do" }).click();
    await page.getByRole("option", { name: "Refuse the request" }).click();
    await proj.getByRole("button", { name: "Save" }).click();
    await expect(proj.getByRole("button", { name: "Save" })).toBeDisabled();
    const sp = await stored("project_security_policies", "project_id", projectId);
    expect(sp?.guardrails?.injection?.mode).toBe("flag"); // what the project asked for is kept as typed
    const eff = await effective();
    expect(eff?.guardrails.injection.mode).toBe("block"); // the database never lets it fall below the baseline
    expect(eff?.guardrails.harm.mode).toBe("block");
    expect(eff?.guardrails.pii.mode).toBe("flag");

    // switching the project's injection off does not switch the baseline off either
    await page.reload();
    await proj.getByRole("switch", { name: "Prompt injection: on or off" }).click();
    await proj.getByRole("button", { name: "Save" }).click();
    await expect(proj.getByRole("button", { name: "Save" })).toBeDisabled();
    expect((await effective())?.guardrails.injection.mode).toBe("block");

    // changes are in the audit log
    await page.goto("/audit");
    await expect(page.getByTestId("audit-row").filter({ hasText: "Changed the organization's security baseline" }).or(page.getByTestId("audit-row").filter({ hasText: "Set the organization's security baseline" }))).toHaveCount(1);
    await expect(page.getByTestId("audit-row").filter({ hasText: /security rules/ }).first()).toBeVisible();
  });

  test("tool allow and deny lists: typed, merged by the database (never weaker), mistakes explained, readable on a phone", async ({ page }) => {
    const toolEff = async () => ((await rows(`projects?id=eq.${projectId}&select=effective_security_policy`))[0] as { effective_security_policy: { guardrails: { tool_abuse?: { mode: string; allow?: string[]; deny?: string[] } } } }).effective_security_policy.guardrails.tool_abuse;
    await signIn(page);
    await page.goto("/security");
    const org = page.getByTestId("policy-org");
    const proj = page.getByTestId("policy-project");
    await org.getByRole("switch", { name: "Dangerous tool calls: on or off" }).click();
    await org.getByRole("combobox", { name: "Dangerous tool calls: what to do" }).click();
    await page.getByRole("option", { name: "Refuse the request" }).click();
    await org.getByLabel("Tools to refuse by name").fill("send_email\ndelete_account");
    await org.getByLabel("Only these tools are allowed (optional)").fill("search, read_file, write_file");
    // a mistake is explained next to the Save button and blocks it (the database would refuse it too)
    await org.getByLabel("Tools to refuse by name").fill("send_email\nbad/name");
    await expect(org.getByTestId("tool-problem-org")).toContainText("“bad/name” is not a tool name");
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled();
    await org.getByLabel("Tools to refuse by name").fill("send_email\ndelete_account");
    await expect(org.getByTestId("tool-problem-org")).toHaveCount(0);
    await org.getByRole("button", { name: "Save" }).click();
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled();
    const so = await stored("org_security_policies", "org_id", orgId) as { guardrails?: Record<string, { deny?: string[]; allow?: string[] }> } | undefined;
    expect(so?.guardrails?.tool_abuse?.deny).toEqual(["send_email", "delete_account"]);
    expect(so?.guardrails?.tool_abuse?.allow).toEqual(["search", "read_file", "write_file"]);

    // the project adds a refusal of its own and tries to ALLOW more than the organization does
    await page.reload();
    await proj.getByRole("switch", { name: "Dangerous tool calls: on or off" }).click();
    await proj.getByLabel("Tools to refuse by name").fill("pay");
    await proj.getByLabel("Only these tools are allowed (optional)").fill("search\ndelete_everything");
    await proj.getByRole("button", { name: "Save" }).click();
    await expect(proj.getByRole("button", { name: "Save" })).toBeDisabled();
    const eff = await toolEff();
    expect(eff?.mode).toBe("block"); // never weaker than the organization
    expect(eff?.deny).toEqual(["send_email", "delete_account", "pay"]); // union
    expect(eff?.allow).toEqual(["search"]); // intersection: delete_everything was never allowed by the organization
    await page.reload();
    await expect(proj.getByTestId("why-tool-lists-project")).toContainText("also refused: send_email, delete_account");
    await expect(proj.getByTestId("why-tool-lists-project")).toContainText("only these tools are allowed: search");
    await expect(proj.getByLabel("Tools to refuse by name")).toHaveValue("pay"); // what the project typed is kept as typed

    // discard restores the text
    await proj.getByLabel("Tools to refuse by name").fill("something_else");
    await proj.getByRole("button", { name: "Discard changes" }).click();
    await expect(proj.getByLabel("Tools to refuse by name")).toHaveValue("pay");

    for (const theme of ["light", "dark"] as const) {
      await page.addInitScript((t) => localStorage.setItem("gw-theme", t), theme);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/security");
        await expect(org.getByLabel("Tools to refuse by name")).toBeVisible();
        expect(await axeSerious(page), `axe ${theme} ${width}`).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `no sideways scroll ${theme} ${width}`).toBe(true);
      }
    }

    // clean up for the next tests: both tool lists and the guardrail off
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/security");
    await proj.getByRole("switch", { name: "Dangerous tool calls: on or off" }).click();
    await proj.getByRole("button", { name: "Save" }).click();
    await expect(proj.getByRole("button", { name: "Save" })).toBeDisabled();
    await org.getByRole("switch", { name: "Dangerous tool calls: on or off" }).click();
    await org.getByRole("button", { name: "Save" }).click();
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  test("discarding changes and the streaming switch", async ({ page }) => {
    await signIn(page);
    await page.goto("/security");
    const org = page.getByTestId("policy-org");
    const hold = org.getByRole("switch", { name: "Check streamed answers before showing them" });
    await hold.click();
    await expect(org.getByRole("button", { name: "Discard changes" })).toBeVisible();
    await org.getByRole("button", { name: "Discard changes" }).click();
    await expect(hold).toHaveAttribute("aria-checked", "false");
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled();
    await hold.click();
    await org.getByRole("button", { name: "Save" }).click();
    await expect(org.getByRole("button", { name: "Save" })).toBeDisabled();
    expect((await stored("org_security_policies", "org_id", orgId))?.streaming?.hold_back).toBe(true);
  });

  test("topic and keyword rules: add, error inside the dialog, switch off, edit, project rule, delete", async ({ page }) => {
    await signIn(page);
    await page.goto("/security");
    const org = page.getByTestId("rules-org");
    const proj = page.getByTestId("rules-project");
    const dlg = page.getByRole("dialog");
    const dbRules = () => rows(`security_rules?org_id=eq.${orgId}&select=id,project_id,name,enabled,config&order=created_at`) as Promise<{ id: string; project_id: string | null; name: string; enabled: boolean; config: { words: string[]; stage: string; action: string; reply?: string } }[]>;
    await expect(org.getByTestId("rules-empty-org")).toBeVisible();

    // a mistake is explained inside the dialog, and nothing is saved
    await org.getByRole("button", { name: "Add a rule" }).click();
    await dlg.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg.getByText("Give the rule a name")).toBeVisible();
    await dlg.getByLabel("Name").fill("No crypto");
    await dlg.getByLabel("Words or phrases (one per line, or separated by commas)").fill("bitcoin, crypto currency\nNFT");
    await dlg.getByRole("combobox", { name: "What to do" }).click();
    await page.getByRole("option", { name: "Refuse", exact: true }).click();
    await dlg.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg).toBeHidden();
    const li = org.getByTestId(/^rule-/).first();
    await expect(li).toContainText("No crypto");
    await expect(li).toContainText("bitcoin, crypto currency, NFT");
    await expect(li).toContainText("Refuse");
    let db = await dbRules();
    expect(db).toHaveLength(1);
    expect(db[0].project_id).toBeNull();
    expect(db[0].config).toEqual({ words: ["bitcoin", "crypto currency", "NFT"], stage: "both", action: "block" });

    // switch it off and on (visible On/Off, accessible name)
    const sw = org.getByRole("switch", { name: "No crypto: on or off" });
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await expect(li).toContainText("Off");
    await expect.poll(async () => (await dbRules())[0].enabled).toBe(false);
    await sw.click();
    await expect.poll(async () => (await dbRules())[0].enabled).toBe(true);

    // edit: "Replace the answer" needs a sentence and only works for answers
    await org.getByRole("button", { name: "Edit rule No crypto" }).click();
    await dlg.getByRole("combobox", { name: "What to do" }).click();
    await page.getByRole("option", { name: "Replace the answer" }).click();
    await expect(dlg.getByRole("combobox", { name: "Where to look" })).toContainText("answers");
    await dlg.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg.getByText("Write the sentence to answer with")).toBeVisible();
    await dlg.getByLabel("Answer with this sentence instead").fill("Please ask our team about that.");
    await dlg.getByRole("button", { name: "Save rule" }).click();
    await expect(dlg).toBeHidden();
    db = await dbRules();
    expect(db[0].config).toMatchObject({ stage: "out", action: "replace", reply: "Please ask our team about that." });

    // a rule of this project only
    await proj.getByRole("button", { name: "Add a rule" }).click();
    await dlg.getByLabel("Name").fill("Brand voice");
    await dlg.getByLabel("Words or phrases (one per line, or separated by commas)").fill("cheap\nbargain");
    await dlg.getByRole("button", { name: "Save rule" }).click();
    await expect(proj.getByTestId(/^rule-/).first()).toContainText("Brand voice");
    db = await dbRules();
    expect(db.find((r) => r.name === "Brand voice")?.project_id).toBe(projectId);
    expect((await effective() as unknown as { rules: { n: string }[] }).rules.map((r) => r.n)).toEqual(["No crypto", "Brand voice"]); // the organization's first

    // delete asks first; Cancel changes nothing
    await org.getByRole("button", { name: "Delete rule No crypto" }).click();
    await dlg.getByRole("button", { name: "Cancel" }).click();
    expect(await dbRules()).toHaveLength(2);
    await org.getByRole("button", { name: "Delete rule No crypto" }).click();
    await dlg.getByRole("button", { name: "Delete rule" }).click();
    await expect(org.getByTestId("rules-empty-org")).toBeVisible();
    expect((await dbRules()).map((r) => r.name)).toEqual(["Brand voice"]);
  });

  test("required answer format: mistakes explained, saved, switched off, removed", async ({ page }) => {
    await signIn(page);
    await page.goto("/security");
    const card = page.getByTestId("schema-card");
    const db = () => rows(`security_rules?project_id=eq.${projectId}&kind=eq.schema&select=id,enabled,config`) as Promise<{ id: string; enabled: boolean; config: { schema: Record<string, unknown> } }[]>;
    await expect(card.getByText("No schema saved yet.")).toBeVisible();
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled();
    await card.getByRole("button", { name: "Start from an example" }).click();
    await expect(card.getByLabel("JSON schema")).toHaveValue(/"required": \["answer"\]/);

    // not JSON, then a keyword the gateway does not understand (the database names it)
    await card.getByLabel("JSON schema").fill("{ nope");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByText("That is not valid JSON")).toBeVisible();
    await card.getByLabel("JSON schema").fill('{"type":"object","pattern":"^a"}');
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByText(/The keyword "pattern" is not supported/)).toBeVisible();
    expect(await db()).toHaveLength(0);

    // a good one
    await card.getByLabel("JSON schema").fill('{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}');
    await card.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved. Gateways pick it up within a minute.").first()).toBeVisible();
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled();
    let r = await db();
    expect(r).toHaveLength(1);
    expect(r[0].enabled).toBe(true);
    expect(r[0].config.schema).toMatchObject({ type: "object", required: ["answer"] });
    expect(((await effective()) as unknown as { schema?: { type: string } }).schema?.type).toBe("object"); // what the gateway reads

    // switch it off: the gateway no longer gets it; the same row is kept (one per project)
    const sw = card.getByRole("switch", { name: "Required answer format: on or off" });
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved, and switched off.").first()).toBeVisible();
    r = await db();
    expect(r).toHaveLength(1);
    expect(r[0].enabled).toBe(false);
    expect(((await effective()) as unknown as { schema?: unknown }).schema).toBeUndefined();

    // removing asks first
    await card.getByRole("button", { name: "Remove the schema" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    expect(await db()).toHaveLength(1);
    await card.getByRole("button", { name: "Remove the schema" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(card.getByText("No schema saved yet.")).toBeVisible();
    expect(await db()).toHaveLength(0);

    // leave one in place so the accessibility tests below see a filled card
    await card.getByLabel("JSON schema").fill('{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}');
    await card.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved. Gateways pick it up within a minute.").first()).toBeVisible();
  });

  test("where requests may be sent: no training and regions, merged into the project", async ({ page }) => {
    await signIn(page);
    await page.goto("/security");
    const org = page.getByTestId("routing-org");
    const proj = page.getByTestId("routing-project");
    const orgCard = page.getByTestId("policy-org");
    const stored = async () => ((await rows(`org_security_policies?org_id=eq.${orgId}&select=policy`))[0] as { policy: { routing?: { no_training?: boolean; regions?: string[] } } }).policy.routing;
    const eff = async () => ((await effective()) as unknown as { routing?: { no_training?: boolean; regions?: string[] } }).routing;

    // the catalog's regions are offered; nothing ticked means any region
    await expect(org.getByRole("checkbox", { name: "Region global" })).toBeVisible();
    await expect(org.getByRole("checkbox", { name: "Region global" })).not.toBeChecked();
    expect(await stored()).toBeUndefined();

    await org.getByRole("switch", { name: "Never use a provider that may train on your data" }).click();
    await org.getByRole("checkbox", { name: "Region global" }).click();
    await orgCard.getByRole("button", { name: "Save" }).click();
    await expect(orgCard.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(await stored()).toEqual({ no_training: true, regions: ["global"] });
    await expect(page.getByTestId("summary-org")).toContainText("Requests go to: never a provider that may train on your data; only regions global.");

    // the project inherits it, and says so
    await page.goto("/security");
    await expect(proj.getByTestId("why-routing-project")).toContainText("providers that may train on your data are never used");
    await expect(proj.getByTestId("why-routing-project")).toContainText("only these regions are used: global");
    expect(await eff()).toEqual({ no_training: true, regions: ["global"] });

    // un-ticking everything goes back to "any region"; switching no_training off removes the setting
    await org.getByRole("checkbox", { name: "Region global" }).click();
    await org.getByRole("switch", { name: "Never use a provider that may train on your data" }).click();
    await orgCard.getByRole("button", { name: "Save" }).click();
    await expect(orgCard.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(await stored()).toBeUndefined();
    expect(await eff()).toBeUndefined();
  });

  test("second opinion on borderline findings: off by default, validated, saved, switched off", async ({ page }) => {
    await signIn(page);
    await page.goto("/security");
    const card = page.getByTestId("judge-card");
    const db = async () => (await rows(`security_judge_settings?org_id=eq.${orgId}&select=enabled,daily_budget_usd,model`))[0] as { enabled: boolean; daily_budget_usd: string; model: string } | undefined;
    const sw = card.getByRole("switch", { name: "Second opinion on borderline findings: on or off" });
    await expect(sw).toHaveAttribute("aria-checked", "false"); // off by default
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(await db()).toBeUndefined();
    await sw.click();
    await card.getByLabel("Daily budget (US dollars)").fill("0");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByText(/between 0.01 and 1,000/)).toBeVisible();
    await card.getByLabel("Daily budget (US dollars)").fill("2.5");
    await card.getByLabel("Model (optional)").fill("Not A Model");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByText(/model id/)).toBeVisible();
    await card.getByLabel("Model (optional)").fill("gpt-5-mini");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled(); // only a successful save makes the stored settings equal the draft
    expect(await db()).toMatchObject({ enabled: true, model: "gpt-5-mini" });
    expect(Number((await db())!.daily_budget_usd)).toBe(2.5);
    // the gateway learns it from the policy, and only when there is a policy at all
    expect(((await effective()) as unknown as { judge?: boolean }).judge).toBe(true);
    await sw.click();
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByRole("button", { name: "Save" })).toBeDisabled();
    expect((await db())!.enabled).toBe(false);
    expect(((await effective()) as unknown as { judge?: boolean }).judge).toBeUndefined();
  });

  for (const theme of ["light", "dark"] as const) {
    test(`fits a 390 px screen and passes axe in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signIn(page, theme);
      await page.goto("/security");
      await expect(page.getByTestId("guardrail-pii").first()).toBeVisible();
      await page.getByTestId("policy-project").getByRole("switch", { name: "Personal data: on or off" }).click(); // an expanded row has its selects too
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await axeSerious(page)).toEqual([]);
    });
  }
});
