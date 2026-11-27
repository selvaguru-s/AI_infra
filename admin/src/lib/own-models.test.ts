import { describe, expect, it } from "vitest";
import { canExport, exportFileName, isStatus, toJsonl, toJsonlLine } from "./own-models";

const ok = { messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }], answer: "hello" };

describe("toJsonlLine", () => {
  it("writes the chat fine-tuning format with the answer last", () => {
    expect(JSON.parse(toJsonlLine(ok)!)).toEqual({ messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }, { role: "assistant", content: "hello" }] });
  });
  it("drops what cannot train: no answer, no messages, a bad role, a last message that is not the user's", () => {
    expect(toJsonlLine({ ...ok, answer: "  " })).toBeNull();
    expect(toJsonlLine({ messages: [], answer: "x" })).toBeNull();
    expect(toJsonlLine({ messages: "nope", answer: "x" })).toBeNull();
    expect(toJsonlLine({ messages: [{ role: "tool", content: "x" }], answer: "x" })).toBeNull();
    expect(toJsonlLine({ messages: [{ role: "user", content: 5 }], answer: "x" })).toBeNull();
    expect(toJsonlLine({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }], answer: "x" })).toBeNull();
  });
});
describe("toJsonl", () => {
  it("one line per usable example and counts the skipped ones", () => {
    const r = toJsonl([ok, { messages: [], answer: "x" }, ok]);
    expect(r.lines).toBe(2); expect(r.skipped).toBe(1);
    expect(r.text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(r.text.endsWith("\n")).toBe(true);
  });
  it("is empty for no rows", () => { expect(toJsonl([])).toEqual({ text: "", lines: 0, skipped: 0 }); });
});
describe("status helpers", () => {
  it("exports only while quoted, accepted or training", () => {
    expect(["quoted", "accepted", "training"].every((s) => canExport(s as never))).toBe(true);
    expect(["requested", "delivered", "live", "retired", "rejected", "failed", "cancelled"].some((s) => canExport(s as never))).toBe(false);
  });
  it("only known statuses are accepted from the URL", () => { expect(isStatus("training")).toBe(true); expect(isStatus("x")).toBe(false); expect(isStatus(undefined)).toBe(false); });
});
describe("exportFileName", () => {
  it("is safe and says which part", () => {
    expect(exportFileName("support bot/v1", "train")).toBe("support-bot-v1-train.jsonl");
    const odd = exportFileName("../../etc", "held_out");
    expect(odd).not.toContain("/"); expect(odd.endsWith("-held-out.jsonl")).toBe(true);
    expect(exportFileName("", "train")).toBe("dataset-train.jsonl");
  });
});
