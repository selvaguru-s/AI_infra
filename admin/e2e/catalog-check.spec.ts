import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ensureUser, PASSWORD, rows } from "./helpers";

// The platform-admin catalog check. Needs the dev stack (gateway :8086 with platform keys for every provider, mock :9001 with controllable lists).
const OWNER = "e2e-operator@gateway.local";
const SB = process.env.SUPABASE_URL!.replace(/\/$/, "");
const SEC = process.env.SUPABASE_SECRET_KEY!;
const MOCK = process.env.MOCK_URL ?? "http://127.0.0.1:9001";
let ownerId = "";

async function svc(method: string, path: string, body?: unknown) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { apikey: SEC, Authorization: `Bearer ${SEC}`, "Content-Type": "application/json", Prefer: "return=representation,resolution=ignore-duplicates" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const setLists = (lists: Record<string, string[]>) => fetch(`${MOCK}/_models`, { method: "POST", body: JSON.stringify(lists) });

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3100/catalog");
}

test.beforeAll(async () => {
  ownerId = await ensureUser(OWNER);
  await svc("POST", "platform_admins", { user_id: ownerId });
});
test.afterAll(async () => {
  await svc("DELETE", `platform_admins?user_id=eq.${ownerId}`);
  await setLists({}); // the dev mock goes back to empty lists
});

// PARKED (Azure-only plan, Z0): needs model lists from OpenAI, Anthropic, Google and Bedrock. Module Z4 removes the catalog check; R1 re-adds an Azure deployments check.
test.fixme("a platform admin checks the catalog: broken routes, dated names, unknown models; accessible; fits a phone", async ({ page }) => {
  test.setTimeout(180_000);
  // our real catalog, then what the providers "offer": everything except Claude Haiku on Anthropic, a dated name for one OpenAI id, plus one unknown OpenAI model
  const routes = (await rows("model_routes?enabled=eq.true&select=provider,provider_model_id,models!inner(public_name,owner_org_id,enabled)&models.owner_org_id=is.null&models.enabled=eq.true&limit=2000")) as { provider: string; provider_model_id: string }[];
  const ids = (p: string) => [...new Set(routes.filter((r) => r.provider === p).map((r) => r.provider_model_id))];
  const dated = ids("openai")[0];
  await setLists({
    openai: [...ids("openai").map((i) => (i === dated ? `${i}-2025-08-07` : i)), "brand-new-model-x"],
    anthropic: ids("anthropic").filter((i) => i !== "claude-haiku-5-5"),
    google: ids("google"),
    bedrock: ids("bedrock"),
  });

  await signIn(page);
  await page.goto("/pricing");
  await expect(page.getByRole("heading", { name: "Check models against the providers" })).toBeVisible();
  await expect(page.getByText(/Prices are not checked/)).toBeVisible();
  await page.getByRole("button", { name: "Check models" }).click();
  await expect(page.getByRole("status").filter({ hasText: /providers checked/ })).toBeVisible({ timeout: 60_000 });

  const anth = page.getByRole("region", { name: "Anthropic check" });
  await expect(anth).toContainText("1 route not found at the provider");
  await expect(anth).toContainText("claude-haiku-5-5");
  await expect(anth).toContainText("Requests to these routes will fail and fall back");
  const openai = page.getByRole("region", { name: "OpenAI check" });
  await expect(openai).toContainText("All routes found");
  await expect(openai).toContainText("Found under a dated name");
  await expect(openai).toContainText(`${dated}-2025-08-07`);
  await openai.getByText(/Offered by the provider but not in our catalog \(1\)/).click();
  await expect(openai).toContainText("brand-new-model-x");
  await expect(page.getByRole("region", { name: "Google Gemini check" })).toContainText("All routes found");
  await expect(page.getByRole("region", { name: "Amazon Bedrock check" })).toContainText("All routes found");
  await expect(page.getByRole("status").filter({ hasText: /1 broken route/ })).toBeVisible();

  // accessible in light and dark (labels, contrast, landmarks), and no sideways scrolling on a phone
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => document.documentElement.classList.toggle("dark", t === "dark"), theme);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")}`)).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("region", { name: "Anthropic check" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// PARKED (Azure-only plan, Z0): needs model lists from OpenAI, Anthropic, Google and Bedrock. Module Z4 removes the catalog check; R1 re-adds an Azure deployments check.
test.fixme("when every provider offers every id we use, the check says nothing is broken", async ({ page }) => {
  // every provider offers everything we have: nothing is broken
  const routes = (await rows("model_routes?enabled=eq.true&select=provider,provider_model_id,models!inner(owner_org_id,enabled)&models.owner_org_id=is.null&models.enabled=eq.true&limit=2000")) as { provider: string; provider_model_id: string }[];
  const all = (p: string) => [...new Set(routes.filter((r) => r.provider === p).map((r) => r.provider_model_id))];
  await setLists({ openai: all("openai"), anthropic: all("anthropic"), google: all("google"), bedrock: all("bedrock") });
  await signIn(page);
  await page.goto("/pricing");
  await page.getByRole("button", { name: "Check models" }).click();
  await expect(page.getByRole("status").filter({ hasText: /providers checked/ })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("status").filter({ hasText: /no broken routes/ })).toBeVisible();
  for (const name of ["OpenAI check", "Anthropic check", "Google Gemini check", "Amazon Bedrock check"]) await expect(page.getByRole("region", { name })).toContainText("All routes found");
  await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
});
