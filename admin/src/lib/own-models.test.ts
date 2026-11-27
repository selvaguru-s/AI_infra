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

import { MOVES, canQuote, paidLine, quoteProblem, suggestedQuote } from "./own-models";
describe("quote form and moves", () => {
  it("prefills from the base model's suggested prices", () => {
    expect(suggestedQuote({ train_price_usd_per_1k: "5", input_price_per_1m: "0.40", output_price_per_1m: 1.2 }, 300)).toEqual({ train: "1.50", input: "0.4", output: "1.2", note: "" });
    expect(suggestedQuote(null, 300).train).toBe("");
  });
  it("checks the numbers and trims the note", () => {
    expect(quoteProblem({ train: "100", input: "0.4", output: "1.2", note: "  hi " })).toEqual({ ok: true, train: 100, input: 0.4, output: 1.2, note: "hi" });
    expect(quoteProblem({ train: "0", input: "0", output: "0", note: "" })).toMatchObject({ ok: true, note: null });
    for (const f of [{ train: "", input: "1", output: "1" }, { train: "x", input: "1", output: "1" }, { train: "-1", input: "1", output: "1" }, { train: "9999999", input: "1", output: "1" }, { train: "1", input: "1", output: "1000000" }])
      expect(quoteProblem({ ...f, note: "" }).ok).toBe(false);
    expect(quoteProblem({ train: "1", input: "1", output: "1", note: "x".repeat(1001) }).ok).toBe(false);
  });
  it("offers only moves the status machine allows, and says which refund", () => {
    expect(MOVES.requested.map((m) => m.to)).toEqual(["rejected"]);
    expect(MOVES.accepted.map((m) => m.to)).toEqual(["training", "rejected"]);
    expect(MOVES.accepted.find((m) => m.to === "rejected")!.refunds).toBe(true);
    expect(MOVES.quoted.find((m) => m.to === "rejected")!.refunds).toBe(false);
    expect(MOVES.training.map((m) => m.to)).toEqual(["failed"]);
    expect(["retired", "rejected", "failed", "cancelled"].every((s) => MOVES[s as keyof typeof MOVES].length === 0)).toBe(true);
    expect(canQuote("quoted")).toBe(true); expect(canQuote("accepted")).toBe(false);
  });
  it("says what was charged", () => {
    expect(paidLine({ charged_micro: null, refunded_micro: null })).toContain("Not charged");
    expect(paidLine({ charged_micro: 0, refunded_micro: null })).toContain("free quote");
    expect(paidLine({ charged_micro: 100_000_000, refunded_micro: null })).toBe("Charged $100.00 (held until the model is live).");
    expect(paidLine({ charged_micro: "100000000", refunded_micro: "100000000" })).toBe("Charged $100.00, refunded $100.00.");
  });
});

import { canDeliver, deliverDefaults, deliverProblem } from "./own-models";
describe("deliver form (F12)", () => {
  const servers = [{ id: "selfhost-off", enabled: false }, { id: "selfhost-gpu1", enabled: true }];
  it("starts with the first server that is on and the model's own name", () => {
    expect(deliverDefaults("support-bot", servers)).toEqual({ provider: "selfhost-gpu1", adapter: "support-bot-v1", note: "" });
    expect(deliverDefaults("x", []).provider).toBe("");
  });
  it("needs a server that is on and a safe name", () => {
    const ok = { provider: "selfhost-gpu1", adapter: "support-bot-v1", note: "" };
    expect(deliverProblem(ok, servers)).toBeNull();
    expect(deliverProblem({ ...ok, provider: "selfhost-off" }, servers)).toMatch(/switched on/);
    expect(deliverProblem({ ...ok, provider: "" }, [])).toMatch(/Catalog/);
    for (const adapter of ["", "has space", "-lead", "x".repeat(201)]) expect(deliverProblem({ ...ok, adapter }, servers), adapter).toMatch(/name your server/);
    expect(deliverProblem({ ...ok, note: "x".repeat(1001) }, servers)).toMatch(/1,000/);
  });
  it("only a request in training is delivered; a delivered one can go live or fail; a live one can be retired", () => {
    expect(canDeliver("training")).toBe(true); expect(canDeliver("accepted")).toBe(false); expect(canDeliver("delivered")).toBe(false);
    expect(MOVES.delivered.map((m) => m.to)).toEqual(["live", "failed"]);
    expect(MOVES.live.map((m) => m.to)).toEqual(["retired"]);
  });
});
