import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, ensureUser, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const ORG = "Keys UI e2e";
const GATEWAY = process.env.GATEWAY_URL ?? "http://localhost:8086";

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

async function chat(key: string, model = "gpt-5-mini") {
  const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "[[mock:words=3]] hello" }] }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Reads the one-time secret out of the "Your new API key" dialog. */
async function readSecret(page: Page): Promise<string> {
  const input = page.getByRole("textbox", { name: "API key" });
  await expect(input).toBeVisible();
  const secret = await input.inputValue();
  expect(secret).toMatch(/^gw_(live|test)_[0-9a-f]{48}$/);
  return secret;
}

test.beforeAll(async () => {
  await deleteOrgsNamed(ORG);
  await ensureUser(OWNER);
});
test.afterAll(async () => {
  await deleteOrgsNamed(ORG);
});

test("create a key in the UI, call the gateway with it, then edit, rotate and revoke", async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole("link", { name: "+ New organization" }).click();
  await page.getByLabel("Organization name").fill(ORG);
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page).toHaveURL(/\/projects/);
  await page.getByLabel("Name").fill("Keys project");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Project created and selected.")).toBeVisible();

  // ---- create ----
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "API keys" }).click();
  await expect(page.getByRole("heading", { name: "API keys" })).toBeVisible();
  await expect(page.getByText("No keys yet", { exact: true })).toBeVisible();
  await expect(page.getByText(/YOUR_GATEWAY_KEY/)).toBeVisible(); // quickstart with the base URL
  await page.getByRole("button", { name: "Create key" }).first().click();
  await page.getByLabel("Name", { exact: true }).fill("backend-prod");
  await page.getByLabel("Monthly budget (USD)").fill("5");
  await page.getByLabel("Requests per minute").fill("60");
  await page.getByLabel("Default tags").fill("team=platform");
  await page.getByRole("button", { name: /Allowed models/ }).click();
  await page.getByRole("option", { name: /\(gpt-5-mini\)/ }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Create key" }).last().click();
  const secret = await readSecret(page);
  await expect(page.getByText(/shown only once/)).toBeVisible();

  // ---- the key works against the real gateway; the allowlist is enforced ----
  const ok = await chat(secret);
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  expect(ok.body.choices[0].message.content).toBeTruthy();
  expect((await chat(secret, "deepseek-chat")).status).toBe(403);

  await page.getByRole("button", { name: "I have saved it" }).click();
  const row = page.getByRole("row", { name: /backend-prod/ });
  await expect(row).toContainText("Active");
  await expect(row).toContainText("$5/mo");
  await expect(row).toContainText("60 req/min");
  await expect(row).toContainText(secret.slice(0, 12));
  expect(await rows(`api_keys?name=eq.backend-prod&select=secret_hash`)).toHaveLength(1); // only a hash is stored
  expect(JSON.stringify(await rows("api_keys?name=eq.backend-prod&select=*"))).not.toContain(secret);

  // ---- edit ----
  await row.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Daily budget (USD)").fill("2");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/Key settings saved/)).toBeVisible();
  await expect(page.getByRole("row", { name: /backend-prod/ })).toContainText("$2/day");

  // ---- validation errors are shown, nothing is created ----
  await page.getByRole("button", { name: "Create key" }).first().click();
  await page.getByLabel("Name", { exact: true }).fill("bad-ip");
  await page.getByLabel("IP allowlist (comma separated, CIDR ok)").fill("not-an-ip");
  await page.getByRole("button", { name: "Create key" }).last().click();
  await expect(page.getByRole("alert").filter({ hasText: /\S/ }).first()).toBeVisible();
  await expect(page.getByRole("textbox", { name: "API key" })).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();

  // ---- rotate: a new secret, the new one works ----
  await page.getByRole("row", { name: /backend-prod/ }).getByRole("button", { name: "Rotate" }).click();
  await page.getByLabel(/Keep the old key working/).fill("1");
  await page.getByRole("button", { name: "Rotate", exact: true }).last().click();
  const rotated = await readSecret(page);
  expect(rotated).not.toBe(secret);
  expect((await chat(rotated)).status).toBe(200);
  await page.getByRole("button", { name: "I have saved it" }).click();

  // ---- revoke ----
  const rotatedRow = page.getByRole("row").filter({ hasText: rotated.slice(0, 12) });
  await rotatedRow.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByText(/Key revoked/)).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: rotated.slice(0, 12) })).toContainText("Revoked");
});

test("provider keys (BYOK): verify, save, mode, revoke; a bad key is refused", async ({ page }) => {
  await signIn(page, OWNER);
  await page.getByRole("button", { name: /Organization/ }).click();
  await page.getByRole("option", { name: ORG, exact: true }).click();
  await expect(page.getByRole("button", { name: /Organization/ })).toContainText(ORG);
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Provider keys" }).click();
  await expect(page.getByRole("heading", { name: "Provider keys" })).toBeVisible();

  await page.getByLabel("API key").fill("sk-e2e-BADKEY-0000");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /\S/ }).first()).toBeVisible();
  await expect(page.getByText("No provider keys yet", { exact: true })).toBeVisible();

  await page.getByLabel("Label (optional)").fill("Prod account");
  await page.getByLabel("API key").fill("sk-e2e-tenant-key-AAAA");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByText(/Saved .*verified with the provider/)).toBeVisible();
  const row = page.getByRole("row").filter({ hasText: "Prod account" });
  await expect(row).toContainText("Verified");
  await expect(row).not.toContainText("sk-e2e-tenant-key-AAAA"); // only a hint is ever shown

  await page.getByRole("button", { name: "Credential mode" }).click();
  await page.getByRole("option", { name: "Hybrid" }).click();
  await expect(page.getByText(/Saved. Gateways pick this up/)).toBeVisible();
  expect(((await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=credential_mode`))[0] as { credential_mode: string }).credential_mode).toBe("hybrid");

  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByText(/revoked and its secret deleted/)).toBeVisible();
  await expect(page.getByText("No provider keys yet", { exact: true })).toBeVisible();
});

test("models page lists the catalog without prices", async ({ page }) => {
  await signIn(page, OWNER);
  await page.goto("/models");
  await expect(page.getByRole("heading", { name: "Models" })).toBeVisible();
  await expect(page.getByRole("rowheader", { name: "gpt-5-mini" })).toBeVisible();
  await expect(page.getByText(/\$/)).toHaveCount(0);
});
