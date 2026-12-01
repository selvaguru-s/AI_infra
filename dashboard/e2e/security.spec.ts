import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteUserAndPersonalOrgs, ensureUser, insertRows, listUserIds, PASSWORD, rows } from "./helpers";

// Phase 4 G3: the Security page. An owner sets the organization's baseline and a project's own settings; the database merges them so a
// project is never weaker than the baseline. Real database, real sign-in. A guardrail whose check does not exist yet says "Not active yet".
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
