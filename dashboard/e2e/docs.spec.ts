import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { AUDIENCES, DOCS, hrefOf, neighbours, pairOf } from "../src/lib/docs";

// Public documentation: a visitor who is NOT signed in. Every page of the registry must load, link to real pages, read well in light and dark and fit a phone.
test.use({ storageState: { cookies: [], origins: [] } });

const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");   // a title may hold regex characters, such as the brackets in "Python SDK (qantuslab)"
const setTheme = (page: Page, theme: string) => page.addInitScript((t) => { try { localStorage.setItem("gw-theme", t); } catch { /* private mode */ } }, theme);


// The diagrams each page must show (a planned diagram cannot silently go missing).
const DIAGRAMS: Record<string, string[]> = {
  "/docs": ["request-path"],
  "/docs/guides/how-it-works": ["request-path", "savings-levers", "who-pays"],
  "/docs/guides/control-costs": ["limit-checks", "budget-meter", "alert-life"],
  "/docs/guides/caching": ["cache-layers"],
  "/docs/guides/choosing-models": ["rule-scope", "selection-order"],
  "/docs/guides/test-before-you-switch": ["prompt-versions", "eval-pipeline"],
  "/docs/guides/quality-over-time": ["quality-loop", "score-blend"],
  "/docs/guides/save-money-safely": ["savings-loop", "weekly-timeline"],
  "/docs/guides/auto-routing": ["auto-pipeline", "goal-weights"],
  "/docs/guides/cheaper-first-and-experiments": ["cascade-flow", "canary-split"],
  "/docs/guides/own-models": ["own-model-path"],
  "/docs/developers/quickstart": ["quickstart-change"],
  "/docs/developers/architecture": ["system-map", "request-sequence", "log-flow"],
  "/docs/developers/headers": ["headers-in-flow"],
  "/docs/developers/model-selection": ["selection-order", "selection-flow", "default-chain"],
  "/docs/developers/auto-routing": ["auto-pipeline-dev", "goal-weights", "sticky-session"],
  "/docs/developers/cascade-and-experiments": ["cascade-flow", "canary-split"],
  "/docs/developers/caching": ["cache-layers"],
  "/docs/developers/feedback-and-prompts": ["prompt-versions"],
  "/docs/developers/quality-data": ["score-blend", "recommendation-rules"],
  "/docs/developers/own-models": ["rollout-order"],
  "/docs/developers/limits-and-failover": ["limit-checks", "budget-sequence", "failover-sequence", "breaker-states"],
};

test.describe("docs (signed out)", () => {
  test("the landing page offers both paths, shows the diagram and lists every page", async ({ page }) => {
    await page.goto("/docs");
    await expect(page.getByRole("heading", { name: "AI Gateway documentation", level: 1 })).toBeVisible();
    await expect(page.locator('[data-path="guides"]')).toContainText(AUDIENCES.guides.cta);
    await expect(page.locator('[data-path="developers"]')).toContainText(AUDIENCES.developers.cta);
    await expect(page.locator('figure[data-diagram="request-path"]')).toBeVisible();
    await expect(page.locator('figure[data-diagram="request-path"] [data-step]')).toHaveCount(10);
    for (const d of DOCS) await expect(page.locator(`[data-docs-home] a[href="${hrefOf(d)}"]`).first(), d.title).toBeVisible();
    await page.locator('[data-path="guides"]').click();
    await expect(page).toHaveURL(hrefOf(DOCS.find((d) => d.audience === "guides")!));
  });

  test("every page loads with one title, a marked sidebar entry, its pair link and previous/next", async ({ page }) => {
    for (const d of DOCS) {
      const res = await page.goto(hrefOf(d));
      expect(res?.status(), hrefOf(d)).toBe(200);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(d.title);
      await expect(page).toHaveTitle(new RegExp(d.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      const side = page.locator("[data-docs-sidebar]");
      await expect(side.locator('a[aria-current="page"]')).toHaveText(d.title);
      const pair = pairOf(d);
      if (pair) await expect(page.locator("[data-doc-pair] a")).toHaveAttribute("href", hrefOf(pair));
      else await expect(page.locator("[data-doc-pair]")).toHaveCount(0);
      const { prev, next } = neighbours(d);
      if (prev) await expect(page.getByRole("link", { name: new RegExp(`Previous\\s*${esc(prev.title)}`) })).toHaveAttribute("href", hrefOf(prev));
      if (next) await expect(page.getByRole("link", { name: new RegExp(`Next\\s*${esc(next.title)}`) })).toHaveAttribute("href", hrefOf(next));
    }
  });

  test("every internal link on every page leads somewhere that exists", async ({ page, request }) => {
    const seen = new Map<string, number>();
    for (const d of [{ audience: "", slug: "" }, ...DOCS]) {
      await page.goto(d.slug ? hrefOf(d as never) : "/docs");
      const hrefs = await page.locator("main a[href]").evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? ""));
      for (const h of hrefs) {
        if (!h.startsWith("/") || h.startsWith("//")) continue;
        const path = h.split("#")[0];
        if (seen.has(path)) continue;
        seen.set(path, (await request.get(path, { maxRedirects: 0 })).status());
      }
    }
    for (const [path, status] of seen) expect(status, path).toBeLessThan(400);
    expect(seen.size).toBeGreaterThan(8);
  });

  test("an unknown page is a 404, and the public header and footer lead to the docs", async ({ page }) => {
    expect((await page.goto("/docs/guides/does-not-exist"))?.status()).toBe(404);
    expect((await page.goto("/docs/nobody/how-it-works"))?.status()).toBe(404);
    await page.goto("/models");
    await page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Docs" }).click();
    await expect(page).toHaveURL(/\/docs$/);
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto("/status");
    await page.getByRole("navigation", { name: "Footer" }).getByRole("link", { name: "Docs" }).click(); // the top menu is hidden on a phone
    await expect(page).toHaveURL(/\/docs$/);
  });

  test("code samples switch language, use the configured gateway address and copy to the clipboard", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/docs/developers/quickstart");
    const tabs = page.locator('[data-code-tabs="chat"]');
    await expect(tabs.getByRole("tab", { name: "curl" })).toHaveAttribute("aria-selected", "true");
    await expect(tabs.locator("pre")).toContainText("/v1/chat/completions");
    await tabs.getByRole("tab", { name: "Python" }).click();
    await expect(tabs.locator("pre:visible")).toContainText("OpenAI(base_url=");
    await tabs.getByRole("tab", { name: "Node" }).click();
    await expect(tabs.locator("pre:visible")).toContainText("baseURL:");
    const shown = await tabs.locator("pre:visible").innerText();
    await tabs.getByRole("button", { name: /^Copy/ }).click();
    await expect(tabs.getByRole("button", { name: "Copied to clipboard" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shown);
    // the address in the samples is the configured gateway, the same one the Help page uses
    expect(shown).toMatch(/https?:\/\/[^"'\s]+\/v1/);
  });

  test("the pages read well and fit a phone, in light and dark", async ({ page }) => {
    test.setTimeout(300_000);
    const urls = ["/docs", ...DOCS.map(hrefOf)];
    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const u of urls) {
          await page.goto(u);
          await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
          if (width === 390) expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${u} at ${width}px`).toBe(true);
          if (width === 1280) {
            const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
            expect(r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${u} ${theme}: ${v.id} ${v.nodes[0]?.target?.join(" ")} ${(v.nodes[0]?.html ?? "").slice(0, 140)}`)).toEqual([]);
          }
        }
      }
    }
  });


  test("every planned diagram is on its page, with a title and at least two readable parts", async ({ page }) => {
    for (const [url, ids] of Object.entries(DIAGRAMS)) {
      await page.goto(url);
      const found = await page.locator("figure[data-diagram]").evaluateAll((els) => els.map((e) => e.getAttribute("data-diagram")));
      for (const id of ids) expect(found, `${url} should show ${id}`).toContain(id);
      expect(new Set(found).size, `${url}: no diagram twice`).toBe(found.length);
      for (const id of ids) {
        const fig = page.locator(`figure[data-diagram="${id}"]`);
        await expect(fig, `${url} ${id}`).toHaveAttribute("aria-labelledby", `${id}-title`);
        await expect(page.locator(`#${id}-title`)).not.toBeEmpty();
        const parts = await fig.locator("[data-step], [data-part], [data-zone], [data-mark], [data-words] li").count();
        expect(parts, `${url} ${id} parts`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  test("on a phone the diagrams stay inside the screen and their text stays readable", async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 390, height: 800 });
    for (const url of Object.keys(DIAGRAMS)) {
      await page.goto(url);
      const report = await page.evaluate(() => {
        const bad: string[] = [];
        for (const fig of Array.from(document.querySelectorAll<HTMLElement>("figure[data-diagram]"))) {
          const id = fig.getAttribute("data-diagram");
          const r = fig.getBoundingClientRect();
          if (r.left < -1 || r.right > window.innerWidth + 1) bad.push(`${id}: figure leaves the screen (${Math.round(r.left)}..${Math.round(r.right)})`);
          for (const el of Array.from(fig.querySelectorAll<HTMLElement>("p, li, code, span, figcaption"))) {
            if (el.closest("svg") || !el.textContent?.trim() || el.children.length > 0 && el.tagName !== "P") continue;
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs < 12) bad.push(`${id}: "${el.textContent!.trim().slice(0, 30)}" is ${fs}px`);
          }
          for (const t of Array.from(fig.querySelectorAll<SVGTextElement>("svg text"))) {
            const fs = parseFloat(getComputedStyle(t).fontSize);
            if (fs < 12) bad.push(`${id}: svg text is ${fs}px`);
          }
          // text boxes must not poke out of their cards (clipped or overlapping text)
          for (const el of Array.from(fig.querySelectorAll<HTMLElement>("[data-step] p, [data-step] li"))) {
            const box = el.closest<HTMLElement>("[data-step]")!.getBoundingClientRect();
            const b = el.getBoundingClientRect();
            if (b.right > box.right + 1 || b.left < box.left - 1) bad.push(`${id}: text sticks out of its box`);
          }
        }
        return bad;
      });
      expect(report, url).toEqual([]);
    }
  });

  test("a sequence diagram scrolls inside its own region, can be focused, and has the same steps in words", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto("/docs/developers/architecture");
    const fig = page.locator('figure[data-diagram="request-sequence"]');
    const region = fig.locator('[role="region"]');
    await expect(region).toHaveAttribute("tabindex", "0");
    await expect(region).toHaveAttribute("aria-label", /scrolls sideways/);
    expect(await region.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true); // wider than the phone: it scrolls in its region, not the page
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const messages = await fig.locator("svg text").count();
    const words = await fig.locator("[data-words] li").count();
    expect(words).toBe(9);
    expect(messages).toBeGreaterThanOrEqual(words); // every message is drawn
    await region.focus();
    await expect(region).toBeFocused();
  });

  test("the phone menu opens and leads to another page", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto("/docs/guides/how-it-works");
    await expect(page.locator("[data-docs-sidebar]")).toBeHidden();
    await page.locator("[data-docs-menu] summary").click();
    await page.locator("[data-docs-menu]").getByRole("link", { name: "Caching", exact: true }).click();
    await expect(page).toHaveURL(/\/docs\/guides\/caching$/);
  });
});
