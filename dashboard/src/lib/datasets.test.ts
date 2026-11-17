import { describe, expect, it } from "vitest";
import { clip, describeSource, parseJsonl, questionOf } from "./datasets";

describe("parseJsonl", () => {
  it("reads messages and input lines, skipping blanks, and keeps line numbers for errors", () => {
    const text = [
      JSON.stringify({ messages: [{ role: "user", content: "Q1" }], expected_answer: "A1", label: "refund" }),
      "",
      JSON.stringify({ input: "Q2", system: "Be brief", expected: "A2" }),
      "not json",
      JSON.stringify([1, 2]),
      JSON.stringify({ messages: [] }),
      JSON.stringify({ messages: [{ role: "alien", content: "x" }] }),
      JSON.stringify({ foo: "bar" }),
      JSON.stringify({ input: "Q3", label: 5 }),
      JSON.stringify({ input: "Q4", original_answer: "was this" }),
    ].join("\n");
    const r = parseJsonl(text);
    expect(r.lines).toBe(9);
    expect(r.items.map((i) => i.expected_answer)).toEqual(["A1", "A2", null]);
    expect(r.items[1].input_messages).toEqual([{ role: "system", content: "Be brief" }, { role: "user", content: "Q2" }]);
    expect(r.items[2].original_answer).toBe("was this");
    expect(r.errors.map((e) => e.line)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(r.errors[0].message).toBe("Not valid JSON.");
  });
  it("handles Windows line endings and a byte-order mark", () => {
    const r = parseJsonl('﻿{"input":"a"}\r\n{"input":"b"}\r\n');
    expect(r.items).toHaveLength(2);
    expect(r.errors).toEqual([]);
  });
  it("limits errors, lines and size", () => {
    expect(parseJsonl("x\n".repeat(80)).errors).toHaveLength(50);
    const many = parseJsonl('{"input":"a"}\n'.repeat(5001));
    expect(many.errors.at(-1)?.message).toMatch(/Too many lines/);
    expect(parseJsonl("x".repeat(5_000_001)).errors[0].line).toBe(0);
    expect(parseJsonl(JSON.stringify({ input: "x".repeat(120_000) })).errors[0].message).toMatch(/100 KB/);
  });
  it("an empty file has no items and no errors", () => {
    expect(parseJsonl("  \n\n")).toEqual({ items: [], errors: [], lines: 0 });
  });
});

describe("item helpers", () => {
  it("finds the question and clips text", () => {
    expect(questionOf([{ role: "system", content: "S" }, { role: "user", content: "Q" }, { role: "assistant", content: "A" }])).toBe("Q");
    expect(questionOf([{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url" }] }])).toBe("hi [non-text]");
    expect(clip("a   b\n c", 50)).toBe("a b c");
    expect(clip("x".repeat(200), 10)).toBe("xxxxxxxxx…");
  });
  it("describes sources", () => {
    expect(describeSource({ kind: "upload" })).toBe("Uploaded file");
    expect(describeSource({ kind: "logs", size: 500, model: "gpt-5-mini", status: "any", feedback: "down", from: "2026-11-01" })).toBe("500 sampled from logs, model gpt-5-mini, 2026-11-01 to now, status any, thumbs down");
    expect(describeSource({})).toBe("Created by hand");
  });
});
