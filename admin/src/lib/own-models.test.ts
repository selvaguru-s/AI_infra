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
    expect(deliverDefaults("support-bot", servers)).toEqual({ provider: "selfhost-gpu1", adapter: "support-bot-v1", note: "", judge: "" });
    expect(deliverDefaults("x", []).provider).toBe("");
  });
  it("needs a server that is on and a safe name", () => {
    const ok = { provider: "selfhost-gpu1", adapter: "support-bot-v1", note: "", judge: "" };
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

import { canRerun, gateOpen, overrideProblem, scoreLine, toleranceProblem, type Gate } from "./own-models";
const gate = (o: Partial<Gate>): Gate => ({ status: "failed", reason: "r", own_name: "bot-v1", source_name: "gpt-5-mini", own_avg: 0.6, source_avg: 0.9, diff: -0.3, tolerance: -0.05, own_rows: 4, own_scored: 4, source_rows: 4, source_scored: 4,
  run_id: "run", run_status: "done", run_total: 8, run_done: 8, judge_model: "gpt-5-mini", ...o });
describe("quality gate (F13)", () => {
  it("opens only for a passed or released-by-hand check", () => {
    for (const s of ["passed", "overridden"] as const) expect(gateOpen(gate({ status: s }))).toBe(true);
    for (const s of ["none", "pending", "error", "failed"] as const) expect(gateOpen(gate({ status: s }))).toBe(false);
    expect(gateOpen(null)).toBe(false);
  });
  it("a check can be run again unless it is running or never existed, and only while delivered", () => {
    expect(canRerun(gate({ status: "failed" }), "delivered")).toBe(true);
    expect(canRerun(gate({ status: "error" }), "delivered")).toBe(true);
    expect(canRerun(gate({ status: "pending" }), "delivered")).toBe(false);
    expect(canRerun(gate({ status: "none", run_id: null }), "delivered")).toBe(false);
    expect(canRerun(gate({ status: "failed" }), "live")).toBe(false);
  });
  it("says the scores in one line", () => {
    expect(scoreLine(gate({}))).toBe("bot-v1 0.60 · gpt-5-mini 0.90 · difference -0.30 (allowed -0.05)");
    expect(scoreLine(gate({ own_avg: null, source_avg: "0.9", diff: 0.02 }))).toBe("bot-v1 — · gpt-5-mini 0.90 · difference +0.02 (allowed -0.05)");
  });
  it("an override needs a real reason", () => {
    expect(overrideProblem("short")).toMatch(/at least 10/);
    expect(overrideProblem("   too short  ")).toMatch(/at least 10/);
    expect(overrideProblem("a real reason here")).toBeNull();
    expect(overrideProblem("x".repeat(1001))).toMatch(/1,000/);
  });
  it("the allowed difference is typed positive and kept negative", () => {
    expect(toleranceProblem("0.05")).toEqual({ ok: true, value: -0.05 });
    expect(toleranceProblem("0")).toEqual({ ok: true, value: -0 });
    for (const v of ["", "x", "-0.1", "1.5"]) expect(toleranceProblem(v).ok, v).toBe(false);
  });
});

import { shadowLine, shadowProblem, type Shadow } from "./own-models";
const sh = (o: Partial<Shadow> = {}): Shadow => ({ judged: 40, wins: 10, ties: 22, losses: 8, errors: 0, today: 12, cost_usd: 0.08, since: null, avg_score: 0.8, enabled: true, rate: 0.02, daily_cap: 100, active: true, judge_model: "m", source_model: "gpt-5-mini", ...o });
describe("shadow settings (F14)", () => {
  it("takes the share in percent and keeps it as a fraction", () => {
    expect(shadowProblem("2", "100")).toEqual({ ok: true, rate: 0.02, cap: 100 });
    expect(shadowProblem("12.5", "1")).toEqual({ ok: true, rate: 0.125, cap: 1 });
    expect(shadowProblem("100", "5000")).toEqual({ ok: true, rate: 1, cap: 5000 });
    for (const [r, c] of [["", "10"], ["0", "10"], ["101", "10"], ["x", "10"], ["2", ""], ["2", "0"], ["2", "5001"], ["2", "1.5"]]) expect(shadowProblem(r, c).ok, `${r} ${c}`).toBe(false);
  });
  it("the one-line state", () => {
    expect(shadowLine(sh())).toBe("40 judged: 10 better, 22 about the same, 8 worse (80% as good or better).");
    expect(shadowLine(sh({ judged: 5, wins: 5, ties: 0, losses: 0 }))).toContain("fewer than 20, so not much to go on");
    expect(shadowLine(sh({ judged: 0, wins: 0, ties: 0, losses: 0 }))).toBe("Nothing replayed yet (2% of gpt-5-mini requests, up to 100 a day).");
    expect(shadowLine(sh({ enabled: false }))).toBe("Switched off.");
  });
});

import { canStopRollout, rolloutLine, type Rollout } from "./own-models";
describe("rollout, operator view (F15)", () => {
  const ro = (o: Partial<Rollout> = {}): Rollout => ({ state: "running", pct: 25, since: "2026-11-27T10:00:00Z", model: "support-bot-v1", requested: "gpt-5-mini", ...o });
  it("says where it stands", () => {
    expect(rolloutLine(ro())).toBe("25% of the requests for gpt-5-mini go to support-bot-v1 since 27 Nov.");
    expect(rolloutLine(ro({ state: "full", pct: 100 }))).toBe("Every request for gpt-5-mini goes to support-bot-v1 since 27 Nov.");
    expect(rolloutLine(ro({ state: "rules", rules: 2, since: undefined }))).toBe("2 rules the customer made by hand send requests to support-bot-v1.");
    expect(rolloutLine(ro({ state: "none", pct: 0 }))).toContain("No requests for gpt-5-mini are sent to support-bot-v1 by rule");
  });
  it("the stop button is there whenever something sends requests to the model", () => {
    expect(canStopRollout(null)).toBe(false);
    expect(canStopRollout(ro({ state: "none" }))).toBe(false);
    for (const state of ["running", "full", "paused", "rules"] as const) expect(canStopRollout(ro({ state }))).toBe(true);
  });
});

import { modelNameOf, titleOf, versionLine, type VersionRow } from "./own-models";
describe("versions, operator view (F16)", () => {
  const vr = (o: Partial<VersionRow> = {}): VersionRow => ({ id: "x", version: 2, status: "live", parent_id: "p", model: "bot-v2", parent_model: "bot-v1", dataset_name: "set", dataset_version: 3, train_examples: 10, created_at: "2026-11-27T10:00:00Z",
    live_since: null, gate_status: "passed", own_avg: 0.95, source_avg: 0.9, source_model: "gpt-5-mini", parent_avg: 0.85, parent_scored: 6, shadow_judged: 40, shadow_wins: 10, shadow_ties: 22, rollout_state: "running", rollout_pct: 25, ...o });
  it("names the model by its version", () => {
    expect(modelNameOf({ name: "bot", version: 2 })).toBe("bot-v2");
    expect(titleOf({ name: "bot", version: 1 })).toBe("bot");
    expect(titleOf({ name: "bot", version: 3 })).toBe("bot (version 3)");
  });
  it("the server name proposed at delivery follows the version", () => {
    expect(deliverDefaults("bot", [{ id: "s", enabled: true }]).adapter).toBe("bot-v1");
    expect(deliverDefaults("bot", [{ id: "s", enabled: true }], 2).adapter).toBe("bot-v2");
  });
  it("one line per version", () => {
    expect(versionLine(vr())).toBe("check 0.95 vs gpt-5-mini 0.90, bot-v1 0.85 · shadow 80% as good or better (40) · serving: 25% of requests");
    expect(versionLine(vr({ own_avg: null, shadow_judged: 0, rollout_state: null, parent_scored: 0 }))).toBe("no check · shadow: none yet · serving: no rule");
    expect(versionLine(vr({ rollout_state: "full" }))).toContain("serving: all requests");
  });
});
