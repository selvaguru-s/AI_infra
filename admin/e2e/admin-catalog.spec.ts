import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows, passOperatorMfa } from "./helpers";

// Platform admin: Catalog page (providers and offers). Needs the dev stack. Creates its own throwaway provider, model and offers and removes them afterwards.
const OWNER = "e2e-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const MODEL = "e2e-admin-model";
const PROV = "e2e-prov";
let ownerId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation,resolution=ignore-duplicates" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function cleanup() {
  const m = (await rows(`models?public_name=eq.${MODEL}&owner_org_id=is.null&select=id`))[0] as { id: string } | undefined;
  if (m) {
    await svc("DELETE", `model_routes?model_id=eq.${m.id}`);
    await svc("DELETE", `models?id=eq.${m.id}`);
  }
  await svc("DELETE", `model_routes?provider=eq.${PROV}`);
  await svc("DELETE", `providers?id=eq.${PROV}`);
  // the history is permanent by design; the throwaway entries of this spec (including the deletes above) are removed so a real admin never sees them
  await svc("DELETE", `catalog_changes?label=like.${MODEL}*`);
  await svc("DELETE", `catalog_changes?label=like.E2E%20Prov*`);
  await svc("DELETE", `catalog_changes?label=like.${PROV}*`);
}

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await passOperatorMfa(page, OWNER);
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}

const orderOf = async () => ((await rows(`model_routes?select=provider,priority,enabled,verified_at,input_price,model_id,models!inner(public_name)&models.public_name=eq.${MODEL}&order=priority`)) as { provider: string; priority: number; enabled: boolean; verified_at: string | null; input_price: string }[]);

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
});
test.afterAll(async () => {
  await cleanup();
  await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
});

test("a customer account is refused: it sees no operator page, only the way out", async ({ page }) => {
  await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "This account is not an operator" })).toBeVisible();
  for (const path of ["/catalog", "/pricing", "/"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "This account is not an operator" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Catalog", exact: true })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test.describe.serial("platform admin: providers and offers", () => {
  test.beforeAll(async () => {
    await svc("POST", "platform_admins", { user_id: ownerId });
    await svc("POST", "models", { public_name: MODEL, display_name: "E2E Admin Model", vendor: "E2E", context_length: 8000, capabilities: { chat: true, streaming: true } });
  });

  test("providers: add one (an Azure resource), refuse a bad id, edit, switch off and on", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page);
    await page.goto("/catalog");
    await expect(page.getByRole("heading", { name: "Catalog", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: /Providers/ }).click();
    const table = page.getByRole("table", { name: "Providers" });
    await expect(table.getByRole("row", { name: /^Azure OpenAI / })).toContainText("Built in");
    for (const name of ["OpenAI", "Anthropic", "Amazon Bedrock", "Google Gemini", "DeepSeek"]) await expect(table.getByRole("row", { name: new RegExp(`^${name} `) })).toHaveCount(0); // Z6: removed providers are not listed

    await page.getByRole("button", { name: "Add provider" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByLabel("Id", { exact: true }).fill("Bad Id!");
    await dlg.getByLabel("Name", { exact: true }).fill("E2E Prov");
    await dlg.getByRole("button", { name: "Add provider" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /lowercase letters/ })).toBeVisible(); // refused before anything is sent
    await dlg.getByLabel("Id", { exact: true }).fill(PROV);
    await dlg.getByLabel("Badge").fill("E2");
    await dlg.getByLabel("Website").fill("https://e2e.example.com");
    await dlg.getByRole("button", { name: "Add provider" }).click();
    await expect(page.getByText(/Gateways pick it up within about a minute/)).toBeVisible();
    const row = table.getByRole("row", { name: /E2E Prov/ });
    await expect(row).toContainText("Built in"); // a provider added here is an Azure resource (adapter azure)
    await expect(row).toContainText("0 of 0");
    expect(((await rows(`providers?id=eq.${PROV}&select=kind,adapter,badge,enabled`))[0] as { kind: string; adapter: string }).adapter).toBe("azure");

    await row.getByRole("button", { name: "Edit E2E Prov" }).click();
    await expect(page.getByRole("dialog").getByLabel("Id", { exact: true })).toBeDisabled();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("E2E Provider");
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(table.getByRole("row", { name: /E2E Provider/ })).toBeVisible();

    await table.getByRole("switch", { name: "E2E Provider is on" }).click();
    await expect(page.getByRole("dialog")).toContainText("Switch off E2E Provider?");
    await page.getByRole("button", { name: "Switch off" }).click();
    await expect(table.getByRole("switch", { name: "E2E Provider is off" })).toBeVisible();
    expect(((await rows(`providers?id=eq.${PROV}&select=enabled`))[0] as { enabled: boolean }).enabled).toBe(false);
    await table.getByRole("switch", { name: "E2E Provider is off" }).click();
    await expect(table.getByRole("switch", { name: "E2E Provider is on" })).toBeVisible();
  });

  // PARKED (Azure-only plan, Z0): orders offers between OpenAI and Bedrock, which are switched off. A1 added the second Azure resource; the Playwright version is rewritten with the operator app in module Z6.
  test.fixme("offers: add two for one model, order them, mark a price checked, switch one off; the public page follows", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page);
    await page.goto("/catalog");
    const table = page.getByRole("table", { name: "Offers" });
    await page.getByLabel("Search offers").fill(MODEL);
    await expect(table.getByText("No offers match.")).toBeVisible();

    // add: a bad price is refused in plain words, then two real offers
    await page.getByRole("button", { name: "Add offer" }).click();
    const dlg = page.getByRole("dialog");
    await dlg.getByRole("combobox", { name: "Model" }).click();
    await page.getByRole("option", { name: `E2E Admin Model (${MODEL})` }).click();
    await dlg.getByRole("combobox", { name: "Provider" }).click();
    await page.getByRole("option", { name: "Amazon Bedrock" }).click();
    await dlg.getByLabel("Provider's model id").fill("us.e2e-v1:0");
    await dlg.getByLabel("Input price").fill("-5");
    await dlg.getByLabel("Output price").fill("2");
    await dlg.getByLabel("Region").fill("us");
    await dlg.getByRole("button", { name: "Add offer" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Prices are USD per 1M tokens/ })).toBeVisible();
    await dlg.getByLabel("Input price").fill("1.5");
    await dlg.getByRole("button", { name: "Add offer" }).click();
    await expect(table.getByRole("row", { name: /Amazon Bedrock/ })).toContainText("tried first");

    await page.getByRole("button", { name: "Add offer" }).click();
    await dlg.getByRole("combobox", { name: "Model" }).click();
    await page.getByRole("option", { name: `E2E Admin Model (${MODEL})` }).click();
    await dlg.getByRole("combobox", { name: "Provider" }).click();
    await page.getByRole("option", { name: "OpenAI", exact: true }).click();
    await dlg.getByLabel("Provider's model id").fill("e2e-openai-1");
    await dlg.getByLabel("Input price").fill("0.5");
    await dlg.getByLabel("Output price").fill("1");
    await dlg.getByRole("button", { name: "Add offer" }).click();
    const bedrock = table.getByRole("row", { name: /Amazon Bedrock/ });
    const openai = table.getByRole("row", { name: /us\.e2e|e2e-openai-1/ }).filter({ hasText: "e2e-openai-1" });
    await expect(openai).toContainText("fallback #1");
    await expect(bedrock).toContainText("Not checked");
    expect((await orderOf()).map((r) => r.provider)).toEqual(["bedrock", "openai"]);

    // the same provider model id twice is refused by the database, with its message
    await page.getByRole("button", { name: "Add offer" }).click();
    await dlg.getByRole("combobox", { name: "Model" }).click();
    await page.getByRole("option", { name: `E2E Admin Model (${MODEL})` }).click();
    await dlg.getByRole("combobox", { name: "Provider" }).click();
    await page.getByRole("option", { name: "OpenAI", exact: true }).click();
    await dlg.getByLabel("Provider's model id").fill("e2e-openai-1");
    await dlg.getByLabel("Input price").fill("1");
    await dlg.getByLabel("Output price").fill("1");
    await dlg.getByRole("button", { name: "Add offer" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /already has an offer with that provider and model id/ })).toBeVisible();
    await dlg.getByRole("button", { name: "Cancel" }).click();

    // order: OpenAI first (keyboard-friendly buttons, saved as one change)
    await bedrock.getByRole("button", { name: `Change the provider order of ${MODEL}` }).click();
    await page.getByRole("button", { name: "Move OpenAI up" }).click();
    await page.getByRole("button", { name: "Save order" }).click();
    await expect(openai).toContainText("tried first");
    await expect(bedrock).toContainText("fallback #1");
    expect((await orderOf()).map((r) => r.provider)).toEqual(["openai", "bedrock"]);

    // mark a price as checked: a changed price loses the mark unless ticked
    await bedrock.getByRole("button", { name: `Edit Amazon Bedrock offer for ${MODEL}` }).click();
    await page.getByRole("dialog").getByLabel("Input price").fill("2");
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(bedrock).toContainText("Not checked");
    await bedrock.getByRole("button", { name: `Edit Amazon Bedrock offer for ${MODEL}` }).click();
    await page.getByRole("dialog").getByLabel("I checked these prices against the provider's price list").check();
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(bedrock).toContainText("Checked");

    // the public page lists both providers, in that order, by their names from the providers table
    await page.goto(`http://localhost:3000/models/${MODEL}`) /* the CUSTOMER app shows what the operator saved */;
    const providers = page.getByRole("table").filter({ hasText: "tried first" });
    await expect(providers).toContainText("OpenAI");
    await expect(providers).toContainText("Amazon Bedrock");
    await expect(providers.getByRole("row").nth(1)).toContainText("tried first");
    await expect(providers.getByRole("row").nth(1)).toContainText("OpenAI");

    // switch the Bedrock offer off: it stops showing publicly and its order label becomes "off"
    await page.goto("/catalog");
    await page.getByLabel("Search offers").fill(MODEL);
    await page.getByRole("switch", { name: `Amazon Bedrock offer for ${MODEL} is on` }).click();
    await expect(page.getByRole("switch", { name: `Amazon Bedrock offer for ${MODEL} is off` })).toBeVisible();
    await expect(table.getByRole("row", { name: /Amazon Bedrock/ })).toContainText("off");
    await page.goto(`http://localhost:3000/models/${MODEL}`) /* the CUSTOMER app shows what the operator saved */;
    await expect(page.getByRole("table").filter({ hasText: "tried first" })).not.toContainText("Amazon Bedrock");
  });

  test("the page is accessible in light and dark and fits a phone", async ({ page }) => {
    test.setTimeout(150_000);
    await signIn(page);
    await page.goto("/catalog");
    await expect(page.getByRole("heading", { name: "Catalog", exact: true })).toBeVisible();
    await page.waitForTimeout(800);
    await axeClean(page, "offers");
    await page.getByRole("tab", { name: /Providers/ }).click();
    await page.waitForTimeout(500);
    await axeClean(page, "providers");
    await page.getByRole("tab", { name: /Offers/ }).click();
    await page.getByRole("button", { name: "Add offer" }).click();
    await page.waitForTimeout(600);
    await axeClean(page, "add-offer dialog");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("heading", { name: "Catalog", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
