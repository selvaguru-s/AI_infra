import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Phase 5 F23: public dataset suggestions (Hugging Face; a mock hub at :9015 in dev). Works on its OWN project ("pw-public-ds").
// Needs the dev stack started by scripts/dev-up.sh (it points the dashboard at the mock hub with HF_HUB_URL).
const OWNER = "dash-owner@gateway.local";
const MOCK = "http://127.0.0.1:9015";
let org = "";
let project = "";

async function seedTraffic() {
  const created = new Date(Date.now() - 3600_000).toISOString().replace("T", " ").replace("Z", "").slice(0, 23);
  const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify({
    request_id: `req_pwpd${i}`, created_at: created, org_id: org, project_id: project, api: "chat", stream: false, model: "gpt-5-mini", provider: "azure",
    use_case: i < 6 ? "summarization" : i < 9 ? "qa" : "", prompt_hash: `h${i}`, system_hash: "", prompt_tokens: 10, completion_tokens: 5,
    messages: JSON.stringify([{ role: "user", content: `SECRET-PRIVATE-TEXT-${i}` }]), answer: `SECRET-ANSWER-${i}`, mask_counts: {},
  }));
  await chExec("INSERT INTO gateway.training_samples FORMAT JSONEachRow", lines.join("\n"));
}
const wipe = async () => {
  if (await chUp()) await chExec(`ALTER TABLE gateway.training_samples DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`).catch(() => {});
  if (project) await deleteRows(`project_training_settings?project_id=eq.${project}`);
};

test.beforeAll(async () => {
  test.skip(!(await fetch(`${MOCK}/_last`).then((r) => r.ok).catch(() => false)), "the mock hub (scripts/mock-hf.mjs) is not running: start the stack with scripts/dev-up.sh");
  const uid = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${uid}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-public-ds&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-public-ds" }))[0].id as string);
  await deleteRows("tunable_base_models?hf_repo=like.pw-pd/*");
  await wipe();
  // the wizard shows its dataset card only when at least one base model is on offer
  await insertRows("tunable_base_models", [{ hf_repo: "pw-pd/Tiny-1B", display_name: "PW Public Tiny", params_b: 1.5, context_length: 8192, good_for: [], min_examples: 3, max_examples: 100,
    train_price_usd_per_1k: 2, input_price_per_1m: 0.4, output_price_per_1m: 1.2, license: "MIT", license_url: "https://example.com/license", license_checked_at: "2026-11-28", enabled: true }]);
});
test.afterAll(async () => { if (project) await wipe(); await deleteRows("tunable_base_models?hf_repo=like.pw-pd/*"); });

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

test.describe.serial("public datasets", () => {
  test("it opens like a shop front with popular datasets as cards, and a category narrows them", async ({ page }) => {
    await open(page, "/own-models/public-datasets");
    await expect(page.getByText("We only show these. Nothing is downloaded")).toBeVisible();
    const res = page.getByTestId("search-results");
    await expect(res.getByRole("heading", { name: "Popular for chat and instructions" })).toBeVisible();
    await expect(res.getByTestId("public-dataset")).toHaveCount(6);   // the seventh mock row is private and never shown
    await expect(res).not.toContainText("hidden-one");
    await expect(page.getByRole("link", { name: "Popular (selected)" })).toHaveAttribute("aria-current", "page");
    await page.getByRole("link", { name: "Summarization" }).click();
    await expect(page).toHaveURL(/uc=summarization/);
    await expect(res.getByRole("heading", { name: "2 datasets for Summarization" })).toBeVisible();
    await expect(res.getByTestId("public-dataset")).toHaveCount(2);
    await expect(res).toContainText("mock-org/news-summaries");
    await expect(res).toContainText("Licence: CC-BY-4.0");
    await expect(res).toContainText("Licence: Unknown: check before use");
    await expect(page.getByRole("link", { name: "Summarization (selected)" })).toHaveAttribute("aria-current", "page");
    const link = res.getByRole("link", { name: /mock-org\/news-summaries/ });
    await expect(link).toHaveAttribute("href", "https://huggingface.co/datasets/mock-org/news-summaries");
    await expect(link).toHaveAttribute("rel", /noopener/);
    expect(await axeSerious(page)).toEqual([]);
  });

  test("sorting changes the order of the cards", async ({ page }) => {
    await open(page, "/own-models/public-datasets");
    const first = () => page.getByTestId("public-dataset").first();
    await expect(first()).toContainText("mock-org/code-instruct");          // most downloaded
    await page.getByLabel("Sort by").selectOption("likes");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page).toHaveURL(/sort=likes/);
    await expect(first()).toContainText("mock-org/code-instruct");          // 300 likes
    await expect(page.getByTestId("public-dataset").nth(1)).toContainText("mock-org/support-chats"); // 120 likes
    await page.getByLabel("Sort by").selectOption("lastModified");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(first()).toContainText("mock-org/no-licence-set");         // updated 2026-11-27
  });

  test("typed words are searched; a hub failure is a plain sentence", async ({ page }) => {
    await open(page, "/own-models/public-datasets?q=support");
    await expect(page.getByTestId("search-results")).toContainText("mock-org/support-chats");
    await expect(page.getByTestId("search-results")).toContainText("looks suitable");
    await page.goto("/own-models/public-datasets?q=break-the-hub");
    await expect(page.getByRole("alert").filter({ hasText: "answered with an error" })).toBeVisible();
  });

  test("suggestions are off by default and send nothing about traffic; turning them on shows the top use cases, and only fixed words leave", async ({ page }) => {
    test.skip(!(await chUp()), "ClickHouse is not running");
    await seedTraffic();
    await open(page, "/own-models/public-datasets");
    const sw = page.getByRole("switch", { name: "Suggest public datasets from my traffic" });
    await expect(sw).not.toBeChecked();
    await expect(page.getByText("Suggest public datasets from my traffic: Off")).toBeVisible();
    await expect(page.getByTestId("suggestion")).toHaveCount(0);
    await sw.click();
    await expect(page.getByText("Suggestions are on.")).toBeVisible();
    await expect(page.getByText("Suggest public datasets from my traffic: On")).toBeVisible();
    const s = page.getByTestId("suggestion");
    await expect(s).toHaveCount(2);
    await expect(s.nth(0)).toContainText("Summarization: 60% of your traffic");
    await expect(s.nth(0)).toContainText("mock-org/news-summaries");
    await expect(s.nth(1)).toContainText("Question answering: 30% of your traffic");
    expect((await rows(`project_training_settings?project_id=eq.${project}&select=suggest_public_datasets`))[0]).toMatchObject({ suggest_public_datasets: true });
    // nothing a customer said ever reached the hub: the last query holds only a fixed filter or word
    const last = (await (await fetch(`${MOCK}/_last`)).json()) as { search: string | null; filter: string | null };
    expect(JSON.stringify(last)).not.toMatch(/SECRET/);
    expect(last.filter ?? last.search).toBeTruthy();
    expect(await axeSerious(page)).toEqual([]);
    await sw.click();
    await expect(page.getByText("Suggest public datasets from my traffic: Off")).toBeVisible();
    await expect(page.getByTestId("suggestion")).toHaveCount(0);
  });

  test("it is reachable from the Own models page and the wizard", async ({ page }) => {
    await open(page, "/own-models");
    await page.getByRole("link", { name: "Public datasets" }).click();
    await expect(page).toHaveURL(/\/own-models\/public-datasets$/);
    await page.goto("/own-models/new");
    await expect(page.getByRole("link", { name: "public datasets" })).toHaveAttribute("href", "/own-models/public-datasets");
  });

  test("dark mode and a phone screen have no serious problems and no sideways scroll", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, "/own-models/public-datasets?uc=qa", "dark");
    await expect(page.getByTestId("search-results")).toContainText("mock-org/support-chats");
    expect(await axeSerious(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
