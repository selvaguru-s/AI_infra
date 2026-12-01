import { describe, expect, it } from "vitest";
import { buildConfig, EMPTY_RULE, parseRule, parseSchemaRow, parseWords, ruleProblem, SCHEMA_EXAMPLE, schemaProblem, toInput, wordsPreview, type RuleInput } from "./security-rules";

const ok: RuleInput = { name: "No crypto", words: "bitcoin, crypto\nNFT", stage: "both", action: "block", reply: "", enabled: true };

describe("security rules", () => {
  it("splits words on lines and commas, trims, collapses spaces and drops repeats", () => {
    expect(parseWords("Bitcoin,  crypto currency\n\n bitcoin ,NFT")).toEqual(["Bitcoin", "crypto currency", "NFT"]);
    expect(parseWords("  \n , ")).toEqual([]);
  });
  it("accepts a good rule and builds the JSON the database takes", () => {
    expect(ruleProblem(ok)).toBeNull();
    expect(buildConfig(ok)).toEqual({ words: ["bitcoin", "crypto", "NFT"], stage: "both", action: "block" });
    expect(buildConfig({ ...ok, stage: "out", action: "replace", reply: "  Ask sales.  " })).toEqual({ words: ["bitcoin", "crypto", "NFT"], stage: "out", action: "replace", reply: "Ask sales." });
  });
  it("catches the usual mistakes with a sentence", () => {
    expect(ruleProblem({ ...ok, name: "  " })).toMatch(/name/);
    expect(ruleProblem({ ...ok, name: "x".repeat(61) })).toMatch(/60/);
    expect(ruleProblem({ ...ok, words: "" })).toMatch(/at least one/);
    expect(ruleProblem({ ...ok, words: "a" })).toMatch(/2 to 60/);
    expect(ruleProblem({ ...ok, words: "x".repeat(61) })).toMatch(/2 to 60/);
    expect(ruleProblem({ ...ok, words: Array.from({ length: 51 }, (_, i) => `word${i}`).join(",") })).toMatch(/up to 50/);
    expect(ruleProblem({ ...ok, action: "replace", stage: "both", reply: "x" })).toMatch(/only works for answers/);
    expect(ruleProblem({ ...ok, action: "replace", stage: "out", reply: "" })).toMatch(/sentence/);
    expect(ruleProblem({ ...ok, action: "replace", stage: "out", reply: "y".repeat(501) })).toMatch(/500/);
  });
  it("reads a stored row and skips one it cannot understand", () => {
    const row = { id: "1", project_id: null, name: "r", enabled: true, config: { words: ["a1", "b2"], stage: "out", action: "replace", reply: "no" } };
    expect(parseRule(row)).toEqual({ id: "1", projectId: null, name: "r", enabled: true, words: ["a1", "b2"], stage: "out", action: "replace", reply: "no" });
    expect(toInput(parseRule(row)!)).toEqual({ name: "r", words: "a1\nb2", stage: "out", action: "replace", reply: "no", enabled: true });
    for (const config of [null, {}, { words: "x", stage: "in", action: "flag" }, { words: ["a1"], stage: "sideways", action: "flag" }, { words: ["a1"], stage: "in", action: "explode" }, { words: [1], stage: "in", action: "flag" }])
      expect(parseRule({ ...row, config })).toBeNull();
  });
  it("shortens a long list", () => {
    expect(wordsPreview(["a1", "b2"])).toBe("a1, b2");
    expect(wordsPreview(["a1", "b2", "c3", "d4", "e5"])).toBe("a1, b2, c3 and 2 more");
    expect(ruleProblem(EMPTY_RULE)).not.toBeNull();
  });
});

describe("output schema", () => {
  it("accepts the example and explains the usual mistakes", () => {
    expect(schemaProblem(SCHEMA_EXAMPLE)).toBeNull();
    expect(schemaProblem("{")).toMatch(/not valid JSON/);
    expect(schemaProblem("[]")).toMatch(/JSON object/);
    expect(schemaProblem('"x"')).toMatch(/JSON object/);
    expect(schemaProblem('{"properties":{}}')).toMatch(/"type"/);
    expect(schemaProblem(`{"type":"object","description":"${"x".repeat(7000)}"}`)).toMatch(/too long/);
  });
  it("reads the stored row, pretty-printed, and ignores anything else", () => {
    const row = { id: "s", project_id: "p", name: "Output schema", enabled: false, kind: "schema", config: { schema: { type: "object" } } };
    expect(parseSchemaRow(row)).toEqual({ id: "s", enabled: false, text: '{\n  "type": "object"\n}' });
    expect(parseSchemaRow(undefined)).toBeNull();
    expect(parseSchemaRow({ ...row, config: {} })).toBeNull();
    expect(parseRule(row)).toBeNull(); // a schema row is never shown as a keyword rule
  });
});
