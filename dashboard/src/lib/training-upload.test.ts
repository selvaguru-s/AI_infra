import { describe, expect, it } from "vitest";
import { chatProblem, parseTrainingJsonl } from "./training-upload";

const line = (messages: unknown, extra: object = {}) => JSON.stringify({ messages, ...extra });
const ok = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];

describe("chatProblem", () => {
  it("accepts a question and an answer, with or without a system message, and longer chats", () => {
    expect(chatProblem(ok)).toBeNull();
    expect(chatProblem([{ role: "system", content: "be brief" }, ...ok])).toBeNull();
    expect(chatProblem([...ok, { role: "user", content: "more" }, { role: "assistant", content: "ok" }])).toBeNull();
  });
  it("refuses what the training kit refuses", () => {
    expect(chatProblem([ok[0]])).toMatch(/at least a question and an answer/);
    expect(chatProblem([{ role: "user", content: "a" }, { role: "user", content: "b" }, ok[1]])).toMatch(/alternate/);
    expect(chatProblem([ok[0], ok[1], { role: "user", content: "x" }])).toMatch(/last message must be the assistant/);
    expect(chatProblem([ok[0], { role: "system", content: "late" }, ok[1]])).toMatch(/system message can only come first/);
    expect(chatProblem([{ role: "system", content: "s" }, ok[1]])).toMatch(/alternate|no question/);
    expect(chatProblem([{ role: "tool", content: "t" }, ok[1]])).toMatch(/needs a role/);
    expect(chatProblem([ok[0], { role: "assistant", content: "  " }])).toMatch(/has no text/);
  });
});

describe("parseTrainingJsonl", () => {
  it("splits the last answer from the input and keeps labels", () => {
    const r = parseTrainingJsonl([line(ok, { label: "greeting" }), "", line([{ role: "system", content: "s" }, ...ok])].join("\n"));
    expect(r.errors).toEqual([]);
    expect(r.lines).toBe(2);
    expect(r.items[0]).toEqual({ input_messages: [ok[0]], expected_answer: "hello", label: "greeting" });
    expect(r.items[1].input_messages).toHaveLength(2);
    expect(r.items[1].label).toBeNull();
  });
  it("lists every bad line with its number and creates nothing to use", () => {
    const r = parseTrainingJsonl([line(ok), "not json", line([ok[0]]), JSON.stringify({ input: "x" })].join("\n"));
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4]);
  });
  it("refuses an empty file, a huge file and too many lines", () => {
    expect(parseTrainingJsonl("\n\n").errors[0].message).toMatch(/no examples/);
    expect(parseTrainingJsonl("x".repeat(5_000_001)).errors[0].message).toMatch(/larger than 5 MB/);
    const many = Array.from({ length: 5001 }, () => line(ok)).join("\n");
    expect(parseTrainingJsonl(many).errors.some((e) => /Too many lines/.test(e.message))).toBe(true);
  });
  it("refuses a label that is not text", () => {
    expect(parseTrainingJsonl(line(ok, { label: 5 })).errors[0].message).toMatch(/label/);
  });
});
