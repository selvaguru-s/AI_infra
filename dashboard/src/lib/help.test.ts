import { describe, expect, it } from "vitest";
import { GLOSSARY, PAGE_HELP } from "./help";
import { NAV } from "./roles";

describe("help content", () => {
  it("every page in the menu has a plain-language description", () => {
    for (const n of NAV) expect(PAGE_HELP[n.href], `${n.href} needs help text`).toBeTruthy();
  });
  it("every entry is a real sentence, not a placeholder", () => {
    for (const p of Object.values(PAGE_HELP)) expect(p.text.length).toBeGreaterThan(30);
    for (const g of Object.values(GLOSSARY)) { expect(g.term.length).toBeGreaterThan(1); expect(g.meaning.length).toBeGreaterThan(30); }
  });
});
