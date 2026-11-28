import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// I1: the "Use in your code" boxes on Agents, Prompt detail, Auto routing, Quality, Datasets and Recommendations, and the note on Model rules.
// Works on its OWN project ("pw-use-in-code") and agent/prompt names; everything it creates is removed afterwards.
// The snippets themselves are RUN by tests/e2e/snippets_e2e.py; this spec checks that the boxes show, copy and pass accessibility checks.
const OWNER = "dash-owner@gateway.local";
const AGENT = "pw-snippet-bot";
const SLUG = "pw-snippet-reply";
let org = "";
let project = "";

async function wipe() {
  await deleteRows(`model_profiles?org_id=eq.${org}&name=eq.${AGENT}`);
  if (project) await deleteRows(`prompts?project_id=eq.${project}&slug=eq.${SLUG}`);
}

test.beforeAll(async () => {
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const ex = (await rows(`projects?org_id=eq.${org}&name=eq.pw-use-in-code&select=id`)) as { id: string }[];
  project = ex[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-use-in-code" }))[0].id as string);
  await wipe();
  await insertRows("model_profiles", { org_id: org, name: AGENT, mode: "specific", fixed_model: "gpt-5-mini" });
  const p = (await insertRows("prompts", { org_id: org, project_id: project, slug: SLUG }))[0];
  const v = (await insertRows("prompt_versions", { org_id: org, prompt_id: p.id, default_model: "gpt-5-mini", messages: [{ role: "system", content: "Help {{customer}} in a {{tone}} tone." }] }))[0];
  await insertRows("prompt_labels", { org_id: org, prompt_id: p.id, label: "production", version_id: v.id });
});
test.afterAll(async () => { await wipe(); });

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
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.describe.serial("use in your code", () => {
  test("an agent has a Use in code button; the dialog shows Python, TypeScript and curl with its real name, and Copy says Copied", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "/agents");
    await page.getByRole("button", { name: `Use in code: ${AGENT}` }).click();
    const dlg = page.getByRole("dialog", { name: `Use ${AGENT} in your code` });
    await expect(dlg).toBeVisible();
    await expect(dlg.locator('pre[aria-label="Python code"]')).toContainText(`model="@${AGENT}"`);
    await expect(dlg.locator('pre[aria-label="Python code"]')).toContainText("GATEWAY_API_KEY");
    await dlg.getByRole("tab", { name: "TypeScript" }).click();
    await expect(dlg.locator('pre[aria-label="TypeScript code"]')).toContainText(`model: "@${AGENT}"`);
    await dlg.getByRole("tab", { name: "curl" }).click();
    await expect(dlg.locator('pre[aria-label="curl code"]')).toContainText(`"model":"@${AGENT}"`);
    await dlg.getByRole("button", { name: "Copy code (curl code)" }).click();
    await expect(dlg.getByRole("status").filter({ hasText: "Copied." })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`"model":"@${AGENT}"`);
    expect(await axeSerious(page)).toEqual([]);
    await dlg.getByRole("button", { name: "Close", exact: true }).first().click();
  });

  test("the prompt page shows its slug, the production label and one example value per variable", async ({ page }) => {
    await open(page, `/prompts/${SLUG}`);
    const box = page.getByTestId("use-in-code-prompt");
    await expect(box).toContainText("version the “production” label points at (v1)");
    await expect(box.locator('pre[aria-label="Python code"]')).toContainText(`"id": "${SLUG}"`);
    await expect(box.locator('pre[aria-label="Python code"]')).toContainText('"customer": "your customer"');
    await expect(box.locator('pre[aria-label="Python code"]')).toContainText('"tone": "your tone"');
    await expect(box.locator('pre[aria-label="Python code"]')).toContainText('model="gpt-5-mini"');
    expect(await axeSerious(page)).toEqual([]);
  });

  const pages: [string, string, string, string][] = [
    ["/routing", "auto", 'model="auto"', "x-gateway-goal"],
    ["/quality", "tags", "x-gateway-tags", "customer=acme"],
    ["/datasets", "tags", "x-gateway-tags", "customer=acme"],
    ["/advisor", "feedback", "/v1/feedback", "x-request-id"],
  ];
  for (const [path, kind, a, b] of pages) {
    test(`${path}: a closed 'Use in your code' box opens to the ${kind} snippet`, async ({ page }) => {
      await open(page, path);
      const details = page.locator("details").filter({ hasText: "Use in your code" }).first();
      await expect(details).toBeVisible();
      await expect(details.getByTestId(`use-in-code-${kind}`)).toBeHidden();
      await details.locator("summary").click();
      const box = details.getByTestId(`use-in-code-${kind}`);
      await expect(box.locator('pre[aria-label="Python code"]')).toContainText(a);
      await expect(box.locator('pre[aria-label="Python code"]')).toContainText(b);
      expect(await axeSerious(page)).toEqual([]);
    });
  }

  test("quality offers both the tags and the feedback snippets", async ({ page }) => {
    await open(page, "/quality");
    await expect(page.locator("details").filter({ hasText: "Use in your code" })).toHaveCount(2);
  });

  test("model rules say plainly that no code change is needed", async ({ page }) => {
    await open(page, "/rules");
    await expect(page.getByTestId("rules-no-code")).toContainText("No code change is needed for a rule");
  });

  test("dark mode and a phone screen: no serious problems, no sideways scroll", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, `/prompts/${SLUG}`, "dark");
    await expect(page.getByTestId("use-in-code-prompt")).toBeVisible();
    expect(await axeSerious(page)).toEqual([]);
    expect(await noSideScroll(page)).toBe(true);
    await page.goto("/routing");
    await page.locator("details").filter({ hasText: "Use in your code" }).first().locator("summary").click();
    expect(await axeSerious(page)).toEqual([]);
    expect(await noSideScroll(page)).toBe(true);
  });
});
