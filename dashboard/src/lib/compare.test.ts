import { describe, expect, it } from "vitest";
import { copyAsCode, costText } from "./compare";

describe("compare helpers", () => {
  it("copyAsCode includes model, system, prompt and max tokens, escaped", () => {
    const c = copyAsCode("gpt-5-mini", "Be \"brief\"", "Hi\nthere", 100);
    expect(c).toContain('model="gpt-5-mini"');
    expect(c).toContain('{"role": "system", "content": "Be \\"brief\\""}');
    expect(c).toContain('{"role": "user", "content": "Hi\\nthere"}');
    expect(c).toContain("max_tokens=100");
  });
  it("copyAsCode leaves out an empty system message", () => {
    expect(copyAsCode("m", "  ", "q", 5)).not.toContain('"system"');
  });
  it("costText", () => {
    expect(costText(undefined)).toBe("…");
    expect(costText(0)).toBe("$0");
    expect(costText(0.000123)).toBe("$0.000123");
    expect(costText(1.5)).toBe("$1.5000");
  });
});
