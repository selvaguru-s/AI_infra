import { describe, expect, it } from "vitest";
import { hitRate, pct } from "./cache-math";

describe("cache hit rate (3.4c)", () => {
  it("counts both layers over all requests", () => {
    expect(hitRate({ requests: 200, exactHits: 30, semanticHits: 20 })).toBe(0.25);
    expect(hitRate({ requests: 0, exactHits: 0, semanticHits: 0 })).toBeNull();
  });
  it("formats as a percentage", () => {
    expect(pct(0.25)).toBe("25.0%");
    expect(pct(0.0004)).toBe("<0.1%");
    expect(pct(0)).toBe("0.0%");
    expect(pct(null)).toBe("—");
  });
});
