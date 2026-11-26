import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { chExec, chUp, deleteRows, ensureUser, insertRows, PASSWORD, rows } from "./helpers";

// Phase 5 F4: the Training data page. Works on its OWN project ("pw-training", created here), so "Delete all" never touches real data.
const OWNER = "dash-owner@gateway.local";
let org = "";
let project = "";
let userId = "";
const ids = ["a", "b", "c"].map((c) => `req_${c.repeat(24).replace(/[^0-9a-f]/g, "0").slice(0, 24)}`);
const MODEL = "f4-model";

async function seed() {
  const created = new Date(Date.now() - 3600_000).toISOString().replace("T", " ").replace("Z", "").slice(0, 23);
  const lines = ids.map((id, i) => JSON.stringify({
    request_id: id, created_at: created, org_id: org, project_id: project, api: i === 2 ? "messages" : "chat", stream: i === 1, model: MODEL, provider: "azure-openai", use_case: i === 0 ? "qa" : "",
    prompt_tokens: 10, completion_tokens: 5, messages: JSON.stringify([{ role: "system", content: "Be terse." }, { role: "user", content: `please mail [EMAIL] about order ${i}` }]),
    answer: `sent to [EMAIL] (${i})`, mask_counts: { email: 2 },
  }));
  await chExec("INSERT INTO gateway.training_samples FORMAT JSONEachRow", lines.join("\n"));
  const score = (id: string, s: number) => JSON.stringify({ monitor_id: "00000000-0000-0000-0000-0000000000f4", org_id: org, project_id: project, request_id: id, created_at: created, model: MODEL, score: s, judge_model: "mock-judge" });
  await chExec("INSERT INTO gateway.quality_scores (monitor_id, org_id, project_id, request_id, created_at, model, score, judge_model) FORMAT JSONEachRow", [score(ids[0], 0.9), score(ids[1], 0.4)].join("\n"));
  await insertRows("feedback", { org_id: org, project_id: project, request_id: ids[0], rating: 1, score: 1, source: "dashboard", user_id: userId, creator: `user:${userId}` });
}

async function wipe() {
  await chExec(`ALTER TABLE gateway.training_samples DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`);
  await chExec(`ALTER TABLE gateway.quality_scores DELETE WHERE project_id = '${project}' SETTINGS mutations_sync = 2`);
  await deleteRows(`feedback?project_id=eq.${project}`);
}

test.beforeAll(async () => {
  test.skip(!(await chUp()), "ClickHouse is not running");
  userId = await ensureUser(OWNER);
  org = ((await rows(`org_members?user_id=eq.${userId}&role=eq.owner&select=org_id`))[0] as { org_id: string }).org_id;
  const existing = (await rows(`projects?org_id=eq.${org}&name=eq.pw-training&select=id`)) as { id: string }[];
  project = existing[0]?.id ?? ((await insertRows("projects", { org_id: org, name: "pw-training" }))[0].id as string);
  await wipe();
  await seed();
});
test.afterAll(async () => { if (project) { await wipe(); } });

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

test.describe.serial("training data page", () => {
  test("lists masked samples with score and thumb, a summary, and passes axe", async ({ page }) => {
    await open(page, `/training?model=${MODEL}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Training data");
    await expect(page.getByText("3 samples in this view")).toBeVisible();
    await expect(page.getByText("Masked before saving: 6 emails.")).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: "order 0" });
    await expect(row).toContainText("please mail [EMAIL] about order 0");
    await expect(row).toContainText("sent to [EMAIL] (0)");
    await expect(row).toContainText("0.90");
    await expect(row).toContainText("Up");
    await expect(row).toContainText("qa");
    await expect(page.getByRole("row").filter({ hasText: "order 1" })).toContainText("stream");
    await expect(page.getByRole("main")).not.toContainText("@");
    expect(await axeSerious(page)).toEqual([]);
  });

  test("filters: quality score, thumbs, format, and an empty result", async ({ page }) => {
    await open(page, `/training?model=${MODEL}&minScore=0.8`);
    await expect(page.getByText("1 samples in this view")).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "order 0" })).toBeVisible();
    await page.goto(`/training?model=${MODEL}&thumbs=up`);
    await expect(page.getByText("1 samples in this view")).toBeVisible();
    await page.goto(`/training?model=${MODEL}&api=messages`);
    await expect(page.getByRole("row").filter({ hasText: "order 2" })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: "order 0" })).toHaveCount(0);
    await page.goto(`/training?model=${MODEL}&thumbs=down`);
    await expect(page.getByText("No samples match these filters.")).toBeVisible();
    // the form applies filters too
    await page.goto("/training");
    await page.getByLabel("Quality score at least (0 to 1)").fill("0.8");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page).toHaveURL(/minScore=0.8/);
  });

  test("download is a valid fine-tuning JSONL of the current filter", async ({ page }) => {
    await open(page, "/training");
    const res = await page.request.get(`/training/export?model=${MODEL}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("ndjson");
    expect(res.headers()["content-disposition"]).toContain(".jsonl");
    expect(res.headers()["x-sample-count"]).toBe("3");
    const lines = (await res.text()).trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      const m = JSON.parse(l).messages as { role: string; content: string }[];
      expect(m.at(-1)!.role).toBe("assistant");
      expect(m.at(-2)!.role).toBe("user");
      expect(l).not.toContain("@");
    }
    expect((await page.request.get(`/training/export?model=${MODEL}&minScore=0.8`)).headers()["x-sample-count"]).toBe("1");
  });

  test("delete one sample, then all: dialogs and counts", async ({ page }) => {
    await open(page, `/training?model=${MODEL}`);
    await page.getByRole("button", { name: `Delete sample ${ids[0]}` }).click();
    const dlg = page.getByRole("dialog", { name: "Delete this sample?" });
    await expect(dlg).toBeVisible();
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("row").filter({ hasText: "order 0" })).toBeVisible();
    await page.getByRole("button", { name: `Delete sample ${ids[0]}` }).click();
    await dlg.getByRole("button", { name: "Delete sample" }).click();
    await expect(page.getByText("2 samples in this view")).toBeVisible();
    expect(await chExec(`SELECT count() FROM gateway.training_samples FINAL WHERE project_id = '${project}'`)).toBe("2");
    await page.getByRole("button", { name: "Delete all samples" }).click();
    const all = page.getByRole("dialog", { name: "Delete all training samples?" });
    await expect(all).toContainText("all 2 saved samples");
    await all.getByRole("button", { name: "Delete all 2 samples" }).click();
    await expect(page.getByText("No samples match these filters.")).toBeVisible();
    expect(await chExec(`SELECT count() FROM gateway.training_samples FINAL WHERE project_id = '${project}'`)).toBe("0");
  });

  for (const [theme, width] of [["light", 1280], ["dark", 1280], ["light", 390]] as const) {
    test(`layout and accessibility: ${theme} at ${width} px`, async ({ page }) => {
      await wipe();
      await seed();
      await page.setViewportSize({ width, height: 900 });
      await open(page, `/training?model=${MODEL}`, theme);
      await expect(page.getByText("3 samples in this view")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
      expect(await axeSerious(page)).toEqual([]);
      {
        await page.getByRole("button", { name: "Delete all samples" }).click();
        const dlg = page.getByRole("dialog", { name: "Delete all training samples?" });
        await expect(dlg).toBeVisible();
        await dlg.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished))); // axe must not measure the fade-in
        expect(await axeSerious(page)).toEqual([]);
      }
      await wipe();
    });
  }
});
