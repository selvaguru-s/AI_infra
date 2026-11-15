import { expect, test, type Page } from "@playwright/test";
import { deleteOrgsNamed, deleteUserAndPersonalOrgs, ensureUser, listUserIds, PASSWORD, rows } from "./helpers";

const OWNER = "dash-owner@gateway.local";
const DEV = "dash-dev@gateway.local";
const ORG = "Acme UI e2e";
const SIGNUP = `dash-signup-${Date.now()}@gateway.local`;

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("http://localhost:3000/");
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
}

/** Switching org runs a server action that sets a cookie: wait for it to finish before navigating away. */
async function switchOrgTo(page: Page, name: string) {
  await pickOption(page, "Organization", name);
  await expect(page.getByRole("combobox", { name: /Organization/ })).toContainText(name);
}

async function pickOption(page: Page, selectLabel: string, option: string) {
  // shadcn selects are comboboxes; pages not yet migrated still use HeroUI selects (buttons)
  const name = new RegExp(selectLabel);
  await page.getByRole("combobox", { name }).or(page.getByRole("button", { name })).first().click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test.beforeAll(async () => {
  await deleteOrgsNamed(ORG);
  await ensureUser(OWNER);
  await ensureUser(DEV);
});

test.afterAll(async () => {
  await deleteOrgsNamed(ORG);
  // the sign-up test user (if it was created) goes away together with its personal org
  for (const id of await listUserIds("dash-signup-")) await deleteUserAndPersonalOrgs(id);
});

test("unauthenticated visitors are sent to the login page", async ({ page }) => {
  for (const path of ["/", "/members", "/projects", "/keys"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login/);
  }
  await expect(page.getByText("Sign in to AI Gateway")).toBeVisible();
});

test("wrong password shows an error and stays on the login page", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill(OWNER);
  await page.getByLabel("Password").fill("definitely-wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: /invalid login credentials/i })).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("sign up surfaces the server's validation errors (no real confirmation email is sent from tests)", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Create an account" }).click();
  await expect(page.getByText("Create your account")).toBeVisible();
  await page.getByLabel("Email").fill(SIGNUP); // the .local domain is refused by Supabase's public sign-up
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up", exact: true }).click();
  // either the validation error or, after many runs, Supabase's hosted email rate limit: both are server errors shown to the user
  await expect(page.getByRole("alert").filter({ hasText: /invalid|rate limit/i })).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("owner: create org and project, invite a developer", async ({ page }) => {
  await signIn(page, OWNER);
  // the signup trigger gave every user a personal org
  await expect(page.getByRole("heading", { level: 1 })).toContainText("organization");

  await page.getByRole("link", { name: "+ New organization" }).click();
  await page.getByLabel("Organization name").fill(ORG);
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page).toHaveURL(/\/projects/);
  expect(await rows(`orgs?name=eq.${encodeURIComponent(ORG)}&select=id`)).toHaveLength(1);

  await page.getByLabel("Name").fill("Production app");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Project created and selected.")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Production app" })).toBeVisible();

  await page.getByRole("link", { name: "Members" }).click();
  await expect(page.getByRole("heading", { name: "Members" })).toBeVisible();
  await page.getByLabel("Email").fill(DEV);
  await pickOption(page, "Role for the invited member", "Developer");
  await page.getByRole("button", { name: "Send invite" }).click();
  await expect(page.getByText(/Invite saved/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Pending invites" })).toBeVisible();
  await expect(page.getByRole("cell", { name: DEV })).toBeVisible();
  await signOut(page);
});

test("invited developer joins on sign-in and sees only what a developer may", async ({ page }) => {
  await signIn(page, DEV);
  await switchOrgTo(page, ORG);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(ORG);
  await expect(page.getByText("Developer", { exact: true }).first()).toBeVisible();

  const nav = page.getByRole("navigation", { name: "Main" });
  for (const visible of ["Home", "Projects", "API keys", "Logs", "Members"]) await expect(nav.getByRole("link", { name: visible })).toBeVisible();
  for (const hidden of ["Billing", "Settings"]) await expect(nav.getByRole("link", { name: hidden })).toHaveCount(0);

  // pages the role may not use bounce back to the overview
  await page.goto("/billing");
  await expect(page).toHaveURL("http://localhost:3000/");

  await page.goto("/members");
  await expect(page.getByText(/Only owners and admins can invite or change members/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send invite" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Pending invites" })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: OWNER })).toBeVisible();

  await page.goto("/projects");
  await expect(page.getByText("Only owners and admins can create projects.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create project" })).toHaveCount(0);
  await signOut(page);
});

test("owner promotes the developer to admin; admin limits and the last-owner rule are visible", async ({ page }) => {
  await signIn(page, OWNER);
  await switchOrgTo(page, ORG);
  await page.goto("/members");

  // the sole owner cannot leave: the database refuses and the UI shows why
  await page.getByRole("button", { name: "Leave" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "at least one owner" })).toBeVisible();

  await pickOption(page, `Role of ${DEV}`, "Admin");
  await expect(page.getByText("Role updated.")).toBeVisible();
  await signOut(page);

  await signIn(page, DEV);
  await switchOrgTo(page, ORG);
  await page.goto("/members");
  await expect(page.getByText(/Admins cannot invite owners/)).toBeVisible();
  await page.getByRole("combobox", { name: /Role for the invited member/ }).click();
  const options = await page.getByRole("option").allTextContents();
  expect(options.map((o) => o.trim())).not.toContain("Owner");
  expect(options.map((o) => o.trim())).toContain("Developer");
  await page.keyboard.press("Escape");
  // the owner's row is read-only for an admin: no role selector, no remove button for them
  await expect(page.getByRole("combobox", { name: `Role of ${OWNER}` })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" })).toBeVisible();
  await signOut(page);
});
