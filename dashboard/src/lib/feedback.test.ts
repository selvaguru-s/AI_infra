import { describe, expect, it } from "vitest";
import { upRate } from "./feedback";

describe("upRate (feedback, 3.2b)", () => {
  it("is the share of thumbs up among thumbs", () => {
    expect(upRate({ ups: 3, downs: 1 })).toBe(0.75);
    expect(upRate({ ups: 0, downs: 2 })).toBe(0);
  });
  it("is null when nobody used a thumb (numeric scores only)", () => {
    expect(upRate({ ups: 0, downs: 0 })).toBeNull();
  });
});
