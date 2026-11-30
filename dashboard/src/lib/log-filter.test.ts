import { describe, expect, it } from "vitest";
import { describeFilter, filterCategories } from "./log-filter";

describe("describeFilter", () => {
  it("says nothing when nothing was filtered", () => {
    expect(describeFilter("", "")).toBe("");
    expect(describeFilter("", '{"hate":"high"}')).toBe("");
    expect(describeFilter("weird", "")).toBe("");
  });
  it("names the stage and the categories in plain words", () => {
    expect(describeFilter("input", '{"hate":"medium"}')).toBe("Blocked the prompt: hate (medium)");
    expect(describeFilter("output", '{"self_harm":"high","violence":"low"}')).toBe("Filtered or cut the answer: self-harm (high), violence (low)");
  });
  it("shows 'detected' categories without a severity and keeps unknown names readable", () => {
    expect(describeFilter("input", '{"jailbreak":"detected"}')).toBe("Blocked the prompt: jailbreak attempt");
    expect(describeFilter("output", '{"new_thing":"medium"}')).toBe("Filtered or cut the answer: new thing (medium)");
  });
  it("still says what happened when there are no categories or the detail is junk", () => {
    expect(describeFilter("output", "{}")).toBe("Filtered or cut the answer");
    expect(describeFilter("input", "not json")).toBe("Blocked the prompt");
    expect(filterCategories("[1,2]")).toEqual([]);
    expect(filterCategories('{"a":1}')).toEqual([]);
  });
});
