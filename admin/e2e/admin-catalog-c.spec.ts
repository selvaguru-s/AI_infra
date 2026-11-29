import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Platform admin: Catalog page, session C (models, aliases, history with undo). Needs the dev stack. Creates a throwaway model and alias and removes them afterwards.
const OWNER = "e2e-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const MODEL = "e2e-c-model";
const ALIAS = "e2e-c-nick";
let ownerId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation,resolution=ignore-duplicates" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function cleanup() {
  await svc("DELETE", `model_aliases?alias=eq.${ALIAS}`);
  await svc("DELETE", `models?public_name=eq.${MODEL}&owner_org_id=is.null`);
  // the history is permanent by design; the throwaway entries of this spec (including the delete above) are removed so a rerun starts clean
  await svc("DELETE", `catalog_changes?label=like.${MODEL}*`);
  await svc("DELETE", `catalog_changes?label=like.${ALIAS}*`);
}
async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OWNER);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}
const modelRow = async () => ((await rows(`models?public_name=eq.${MODEL}&owner_org_id=is.null&select=display_name,context_length,enabled,capabilities,input_modalities,vendor,description`)) as { display_name: string; context_length: number; enabled: boolean; capabilities: Record<string, boolean>; input_modalities: string[]; vendor: string | null; description: string | null }[])[0];

async function axeClean(page: Page, where: string) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
    await page.waitForTimeout(500); // colours transition between themes: scan the settled page
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${where} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

test.beforeAll(async () => {
  ownerId = await ensureUser(OWNER);
  await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
  await cleanup();
  await svc("POST", "platform_admins", { user_id: ownerId });
});
test.afterAll(async () => {
  await cleanup();
  await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
});

test.describe.serial("platform admin: models, aliases, history", () => {
  test("models: add (a bad name is refused inside the dialog), edit, switch off and on", async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page);
    await page.goto("/catalog");
    await page.getByRole("tab", { name: /Models/ }).click();
    const table = page.getByRole("table", { name: "Models" });
    await expect(table.getByRole("row", { name: /gpt-5-mini/ })).toBeVisible();

    await page.getByRole("button", { name: "Add model" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Name", { exact: true }).fill("Bad/Name");
    await dlg.getByLabel("Display name").fill("E2E C Model");
    await dlg.getByLabel("Context size").fill("64000");
    await dlg.getByRole("button", { name: "Add model" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /lowercase letters/ })).toBeVisible();
    await dlg.getByLabel("Name", { exact: true }).fill(MODEL);
    await dlg.getByLabel("Vendor").fill("E2E");
    await dlg.getByLabel("Description").fill("A model made by a test.");
    await dlg.getByLabel("Context size").fill("abc");
    await dlg.getByRole("button", { name: "Add model" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /context size is a whole number/ })).toBeVisible();
    await dlg.getByLabel("Context size").fill("64000");
    await dlg.getByLabel("Tools").check();
    await dlg.getByLabel("Vision").check();
    await dlg.locator("#in-image").check();
    await dlg.getByRole("button", { name: "Add model" }).click();
    const row = table.getByRole("row", { name: new RegExp(MODEL) });
    await expect(row).toContainText("E2E C Model");
    await expect(row).toContainText("Chat, Streaming, Tools, Vision");
    await expect(row).toContainText("64,000");
    await expect(row).toContainText("0 of 0"); // no offers yet: it cannot be used
    const db = await modelRow();
    expect(db.capabilities).toMatchObject({ chat: true, streaming: true, tools: true, vision: true, json: false });
    expect(db.input_modalities.sort()).toEqual(["image", "text"]);

    // edit: the name is fixed, other fields change
    await row.getByRole("button", { name: `Edit ${MODEL}` }).click();
    await expect(page.getByRole("dialog").getByLabel("Name", { exact: true })).toBeDisabled();
    await page.getByRole("dialog").getByLabel("Display name").fill("E2E C Model 2");
    await page.getByRole("dialog").getByLabel("Context size").fill("100000");
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(table.getByRole("row", { name: new RegExp(MODEL) })).toContainText("E2E C Model 2");
    expect((await modelRow()).context_length).toBe(100000);

    // switch off asks first and says what happens; switch on is immediate
    await table.getByRole("switch", { name: `${MODEL} is on` }).click();
    await expect(page.getByRole("dialog")).toContainText("Customers can no longer use");
    await page.getByRole("button", { name: "Switch off" }).click();
    await expect(table.getByRole("switch", { name: `${MODEL} is off` })).toBeVisible();
    expect((await modelRow()).enabled).toBe(false);
    await table.getByRole("switch", { name: `${MODEL} is off` }).click();
    await expect(table.getByRole("switch", { name: `${MODEL} is on` })).toBeVisible();
    expect((await modelRow()).enabled).toBe(true);
  });

  test("aliases: add (a slash is refused), switch off, point it somewhere else", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await page.goto("/catalog");
    await page.getByRole("tab", { name: /Aliases/ }).click();
    const table = page.getByRole("table", { name: "Aliases" });
    await page.getByRole("button", { name: "Add alias" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Alias", { exact: true }).fill("has/slash");
    await dlg.getByRole("combobox", { name: "Points to" }).click();
    await page.getByRole("option", { name: `E2E C Model 2 (${MODEL})` }).click();
    await dlg.getByRole("button", { name: "Add alias" }).click();
    await expect(dlg.getByRole("alert").filter({ hasText: /no slashes/ })).toBeVisible();
    await dlg.getByLabel("Alias", { exact: true }).fill(ALIAS);
    await dlg.getByRole("button", { name: "Add alias" }).click();
    const row = table.getByRole("row", { name: new RegExp(ALIAS) });
    await expect(row).toContainText("E2E C Model 2");
    await row.getByRole("switch", { name: `Alias ${ALIAS} is on` }).click();
    await expect(table.getByRole("switch", { name: `Alias ${ALIAS} is off` })).toBeVisible();
    expect(((await rows(`model_aliases?alias=eq.${ALIAS}&select=enabled`))[0] as { enabled: boolean }).enabled).toBe(false);
    await row.getByRole("button", { name: `Edit alias ${ALIAS}` }).click();
    await page.getByRole("dialog").getByRole("combobox", { name: "Points to" }).click();
    await page.getByRole("option", { name: /GPT-5 mini \(gpt-5-mini\)/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(table.getByRole("row", { name: new RegExp(ALIAS) })).toContainText("gpt-5-mini");
    // a model name that already exists cannot be an alias (the database says so, inside the dialog)
    await page.getByRole("button", { name: "Add alias" }).click();
    await page.getByRole("dialog").getByLabel("Alias", { exact: true }).fill(MODEL);
    await page.getByRole("dialog").getByRole("combobox", { name: "Points to" }).click();
    await page.getByRole("option", { name: /GPT-5 mini \(gpt-5-mini\)/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Add alias" }).click();
    await expect(page.getByRole("dialog").getByRole("alert").filter({ hasText: /model with this name already exists/ })).toBeVisible();
  });

  test("history: who changed what, undo restores the old value, an old change waits for the newer one", async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page);
    await page.goto("/catalog");
    await page.getByRole("tab", { name: /History/ }).click();
    const table = page.getByRole("table", { name: "History" });
    await page.getByRole("combobox", { name: "Show" }).click();
    await page.getByRole("option", { name: "Models" }).click();
    const mine = table.getByRole("row").filter({ hasText: MODEL });
    await expect(mine.first()).toContainText("e2e-operator@gateway.local");
    await expect(mine.filter({ hasText: "Created" }).first()).toBeVisible();
    await expect(mine.filter({ hasText: /Context size:\s*64,000.*100,000/ })).toHaveCount(1);
    await expect(mine.filter({ hasText: /Name:\s*E2E C Model\s.*E2E C Model 2/ })).toHaveCount(1);
    await expect(mine.filter({ hasText: "Switched off" }).first()).toBeVisible();

    // the newest entry (switched on) can be undone; the oldest (created) cannot, because the item has changed since
    const undos = mine.getByRole("button", { name: /^Undo change \d+: e2e-c-model$/ });
    await expect(undos.first()).toBeEnabled();
    await expect(undos.last()).toBeDisabled();
    await expect(undos.last()).toHaveAttribute("title", /undo the newer change first/);
    await undos.first().click();
    await expect(page.getByRole("dialog")).toContainText("Undo this change?");
    await expect(page.getByRole("dialog")).toContainText(/switched on/i);
    await page.getByRole("dialog").getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => (await modelRow()).enabled).toBe(false); // the model is off again

    // the row is now exactly as the original "switched off" entry left it, so THAT entry can be undone; the name change (older still) cannot yet
    const original = (text: string | RegExp) => table.getByRole("row").filter({ hasText: MODEL }).filter({ hasText: text }).filter({ hasNotText: "undo of change" });
    const offEntry = original("Switched off").getByRole("button", { name: /Undo change/ });
    const nameEntry = original(/Name:\s*E2E C Model\s.*E2E C Model 2/).getByRole("button", { name: /Undo change/ });
    await expect(nameEntry).toBeDisabled();
    await expect(offEntry).toBeEnabled();
    await offEntry.click();
    await page.getByRole("dialog").getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => (await modelRow()).enabled).toBe(true);

    // now the row is back to what the name change left, so the name change can be undone: the old name returns
    await expect(nameEntry).toBeEnabled();
    await nameEntry.click();
    await expect(page.getByRole("dialog")).toContainText(/Name:\s*E2E C Model\s.*E2E C Model 2/);
    await page.getByRole("dialog").getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => (await modelRow()).display_name).toBe("E2E C Model");
    // every undo is in the history too, with a note
    await expect(table.getByRole("row").filter({ hasText: "undo of change" }).first()).toBeVisible();
  });

  test("history paging: older changes load on request", async ({ page }) => {
    test.setTimeout(120_000);
    const total = ((await rows("catalog_changes?select=id&limit=60")) as unknown[]).length;
    test.skip(total <= 50, "fewer than 51 recorded changes: nothing to page");
    await signIn(page);
    await page.goto("/catalog");
    await page.getByRole("tab", { name: /History/ }).click();
    const table = page.getByRole("table", { name: "History" });
    const before = await table.getByRole("row").count();
    await page.getByRole("button", { name: "Load older changes" }).click();
    await expect.poll(async () => table.getByRole("row").count()).toBeGreaterThan(before);
  });

  test("the new tabs are accessible in light and dark and fit a phone", async ({ page }) => {
    test.setTimeout(180_000);
    await signIn(page);
    await page.goto("/catalog");
    await expect(page.getByRole("heading", { name: "Catalog", exact: true })).toBeVisible();
    await page.waitForTimeout(800);
    await page.getByRole("tab", { name: /Models/ }).click();
    await page.waitForTimeout(400);
    await axeClean(page, "models");
    await page.getByRole("button", { name: "Add model" }).click();
    await page.waitForTimeout(600);
    await axeClean(page, "add-model dialog");
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: /Aliases/ }).click();
    await page.waitForTimeout(400);
    await axeClean(page, "aliases");
    await page.getByRole("tab", { name: /History/ }).click();
    await page.waitForTimeout(500);
    await axeClean(page, "history");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("heading", { name: "Catalog", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
