import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The emerald pilot (packages/ui/src/pilot-emerald.css): every colour pair the file defines must meet WCAG AA, in light and dark. The test READS the real
// CSS, so a changed colour that breaks contrast fails here instead of in front of a user. Also checks the pilot stays scoped: the operator app never loads it.
const ui = (f: string) => readFileSync(join(__dirname, "..", "..", "..", "packages", "ui", "src", f), "utf8");
const pilot = ui("pilot-emerald.css");
const base = ui("styles.css");

/** The `--name: value;` pairs of the first rule whose selector is exactly `selector`. */
function vars(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `rule ${selector}`).toBeGreaterThan(-1);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("\n}", start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
function resolve(v: string, scope: Record<string, string>, fallback: Record<string, string>): string {
  const m = v.match(/^var\((--[\w-]+)\)$/);
  return m ? resolve(scope[m[1]] ?? fallback[m[1]], scope, fallback) : v;
}
type RGB = [number, number, number];
function parse(c: string): { rgb: RGB; a: number } {
  const hex = c.match(/^#([0-9a-f]{6})$/i);
  if (hex) return { rgb: [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as RGB, a: 1 };
  const f = c.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+))?\s*\)$/);
  if (f) return { rgb: [Number(f[1]), Number(f[2]), Number(f[3])], a: f[4] === undefined ? 1 : Number(f[4]) };
  throw new Error(`cannot read the colour ${c}`);
}
const over = (top: string, bottom: string): RGB => { const t = parse(top), b = parse(bottom).rgb; return t.rgb.map((x, i) => Math.round(x * t.a + b[i] * (1 - t.a))) as RGB; };
const lum = ([r, g, b]: RGB) => { const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const ratio = (a: RGB, b: RGB) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

for (const theme of ["light", "dark"] as const) {
  describe(`emerald pilot, ${theme}`, () => {
    const baseVars = vars(base, theme === "light" ? ":root" : ".dark");
    const mine = vars(pilot, theme === "light" ? ':root:has([data-pilot="emerald"])' : ':root.dark:has([data-pilot="emerald"])');
    const get = (name: string): string => resolve(mine[name] ?? baseVars[name], mine, baseVars);
    const page = get("--background"), card = get("--card");
    const on = (fg: string, bg: RGB | string): number => ratio(parse(get(fg)).a < 1 ? over(get(fg), typeof bg === "string" ? bg : `rgb(${bg.join(" ")})`) : parse(get(fg)).rgb, typeof bg === "string" ? parse(bg).rgb : bg);
    const soft = over(get("--brand-soft"), page), accent = over(get("--accent"), page), secondary = parse(get("--secondary")).rgb;

    it("text on a brand fill (buttons, the active toggle) is at least 4.5:1", () => {
      expect(on("--brand-foreground", get("--brand"))).toBeGreaterThanOrEqual(4.5);
      expect(on("--primary-foreground", get("--primary"))).toBeGreaterThanOrEqual(4.5);
      expect(on("--brand-foreground", get("--brand-hover"))).toBeGreaterThanOrEqual(4.5);
    });
    it("brand-coloured text on the page, a card and the soft tint is at least 4.5:1", () => {
      expect(on("--brand-text", page)).toBeGreaterThanOrEqual(4.5);
      expect(on("--brand-text", card)).toBeGreaterThanOrEqual(4.5);
      expect(on("--brand-text", soft)).toBeGreaterThanOrEqual(4.5);
    });
    it("text on the selected-toggle tint is at least 4.5:1", () => {
      expect(on("--accent-foreground", accent)).toBeGreaterThanOrEqual(4.5);
    });
    it("ordinary text keeps 4.5:1 on the surfaces the pilot tints (secondary, row hover)", () => {
      expect(on("--muted-foreground", secondary)).toBeGreaterThanOrEqual(4.5);
      expect(on("--muted-foreground", soft)).toBeGreaterThanOrEqual(4.5);
      expect(on("--foreground", secondary)).toBeGreaterThanOrEqual(4.5);
    });
    it("the focus ring is at least 3:1 against the page and the card", () => {
      expect(on("--ring", page)).toBeGreaterThanOrEqual(3);
      expect(on("--ring", card)).toBeGreaterThanOrEqual(3);
    });
    it("the fill and its hover differ enough to be seen", () => {
      expect(ratio(parse(get("--brand")).rgb, parse(get("--brand-hover")).rgb)).toBeGreaterThan(1.15);
    });
  });
}

describe("the pilot stays scoped", () => {
  it("every rule in the pilot file is under :root:has([data-pilot=\"emerald\"]) or on the [data-pilot=\"emerald\"] wrapper itself", () => {
    const css = pilot.replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...css.matchAll(/(^|\})\s*([^{}@]+?)\s*\{/g)].map((m) => m[2]).filter((s) => !/^(from|to|\d+%)/.test(s));
    expect(selectors.length).toBeGreaterThan(20);
    for (const sel of selectors) for (const part of sel.split(",")) expect(part.trim(), part).toMatch(/\[data-pilot="emerald"\]/);
  });
  it("the dashboard imports the pilot file, the operator app does not", () => {
    expect(readFileSync(join(__dirname, "..", "app", "globals.css"), "utf8")).toContain("pilot-emerald.css");
    for (const f of ["globals.css", "layout.tsx"]) {
      try { expect(readFileSync(join(__dirname, "..", "..", "..", "admin", "src", "app", f), "utf8")).not.toContain("pilot"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    expect(ui("styles.css")).not.toContain("pilot");
  });
  it("only the models layout switches it on", () => {
    expect(readFileSync(join(__dirname, "..", "app", "models", "layout.tsx"), "utf8")).toContain('data-pilot="emerald"');
  });
});
