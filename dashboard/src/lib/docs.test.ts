import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AUDIENCES, DOCS, entriesOf, findDoc, hrefOf, neighbours, pairOf } from "./docs";

describe("docs registry", () => {
  it("has unique slugs per audience and a title and summary for every page", () => {
    const keys = DOCS.map((d) => `${d.audience}/${d.slug}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const d of DOCS) {
      expect(d.slug, d.slug).toMatch(/^[a-z0-9-]+$/);
      expect(d.title.length, d.slug).toBeGreaterThan(2);
      expect(d.summary.length, d.slug).toBeGreaterThan(20);
      expect(Object.keys(AUDIENCES)).toContain(d.audience);
    }
  });
  it("only pairs pages that exist, and pairs are reciprocal", () => {
    for (const d of DOCS.filter((x) => x.pair)) {
      const other = pairOf(d);
      expect(other, `${d.audience}/${d.slug} -> ${d.pair}`).toBeDefined();
      expect(other!.audience).not.toBe(d.audience);
      expect(other!.pair, `${other!.slug} should point back to ${d.slug}`).toBe(d.slug);
    }
  });
  it("chains previous and next without gaps inside each audience", () => {
    for (const a of ["guides", "developers"] as const) {
      const list = entriesOf(a);
      expect(list.length).toBeGreaterThan(0);
      expect(neighbours(list[0]).prev).toBeUndefined();
      expect(neighbours(list[list.length - 1]).next).toBeUndefined();
      for (let i = 0; i < list.length - 1; i++) {
        expect(neighbours(list[i]).next?.slug).toBe(list[i + 1].slug);
        expect(neighbours(list[i + 1]).prev?.slug).toBe(list[i].slug);
      }
    }
  });
  it("builds hrefs and finds pages", () => {
    expect(hrefOf(DOCS[0])).toBe(`/docs/${DOCS[0].audience}/${DOCS[0].slug}`);
    expect(findDoc("guides", "nope")).toBeUndefined();
    expect(findDoc("nope", "how-it-works")).toBeUndefined();
  });
  it("has a content file for every page", () => {
    for (const d of DOCS) expect(existsSync(join(__dirname, "..", "docs", d.audience, `${d.slug}.tsx`)), `${d.audience}/${d.slug}.tsx`).toBe(true);
  });
});
