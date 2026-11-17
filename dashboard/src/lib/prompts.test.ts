import { describe, expect, it } from "vitest";
import { diffLines, hasChanges, labelMap, messagesText, promoteWording, validateMessages, variablesOf } from "./prompts";

describe("prompt helpers", () => {
  it("finds each variable once, in order", () => {
    expect(variablesOf([{ role: "system", content: "Help {{ customer }} with {{topic}}" }, { role: "user", content: "{{question}} {{customer}}" }])).toEqual(["customer", "topic", "question"]);
    expect(variablesOf([{ role: "user", content: "no variables, {single} braces" }])).toEqual([]);
  });
  it("validates messages", () => {
    expect(validateMessages([])).toMatch(/1 to 50/);
    expect(validateMessages([{ role: "user", content: "  " }])).toMatch(/text/);
    expect(validateMessages([{ role: "robot" as never, content: "x" }])).toMatch(/role/);
    expect(validateMessages([{ role: "user", content: "x" }])).toBeNull();
  });
  it("diffs lines", () => {
    const d = diffLines("a\nb\nc", "a\nB\nc\nd");
    expect(d).toEqual([{ kind: "same", text: "a" }, { kind: "del", text: "b" }, { kind: "add", text: "B" }, { kind: "same", text: "c" }, { kind: "add", text: "d" }]);
    expect(hasChanges(diffLines("same", "same"))).toBe(false);
    expect(diffLines("", "x")).toEqual([{ kind: "add", text: "x" }]);
  });
  it("renders messages as text", () => {
    expect(messagesText([{ role: "system", content: "S" }, { role: "user", content: "U" }])).toBe("[system]\nS\n\n[user]\nU");
  });
  it("maps labels to version numbers", () => {
    expect(labelMap([{ label: "production", version_id: "v1id" }, { label: "gone", version_id: "zzz" }], [{ id: "v1id", version: 1 }, { id: "v2id", version: 2 }])).toEqual({ production: 1 });
  });
  it("words promote and rollback", () => {
    expect(promoteWording(2, 1)).toBe("Promote v2 to production");
    expect(promoteWording(1, 2)).toBe("Roll back to v1");
    expect(promoteWording(2, 2)).toBe("v2 is in production");
    expect(promoteWording(1, undefined)).toBe("Promote v1 to production");
  });
});
