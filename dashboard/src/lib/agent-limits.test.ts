import { describe, expect, it } from "vitest";
import { describeLimits, emptyLimits, limitsFromJson, limitsToJson, validateLimits } from "./agent-limits";

describe("agent limits", () => {
  it("round-trips the four keys the gateway reads", () => {
    const stored = { max_input_price: 3, max_output_price: 15, max_latency_ms: 2000, allowed_models: ["gpt-5", "claude-sonnet-5-5"] };
    const form = limitsFromJson(stored);
    expect(form).toEqual({ maxInputPrice: "3", maxOutputPrice: "15", maxLatencyMs: "2000", allowedModels: ["gpt-5", "claude-sonnet-5-5"], explorePct: "" });
    expect(limitsToJson(form)).toEqual(stored);
  });
  it("stores only what is set, and nothing for no limits", () => {
    expect(limitsToJson(emptyLimits())).toEqual({});
    expect(limitsToJson({ ...emptyLimits(), maxOutputPrice: "0.5" })).toEqual({ max_output_price: 0.5 });
    expect(limitsToJson({ ...emptyLimits(), allowedModels: ["a", "a", "b"] })).toEqual({ allowed_models: ["a", "b"] });
  });
  it("ignores anything unexpected in the stored value", () => {
    for (const bad of [null, undefined, "x", 5, [], { max_output_price: -1, max_latency_ms: "fast", allowed_models: "gpt-5" }]) expect(limitsFromJson(bad)).toEqual(emptyLimits());
    expect(limitsFromJson({ allowed_models: ["ok", 5, "BAD NAME", null] }).allowedModels).toEqual(["ok"]);
  });
  it("validates", () => {
    expect(validateLimits(emptyLimits())).toBeNull();
    expect(validateLimits({ maxInputPrice: "3", maxOutputPrice: "15", maxLatencyMs: "2000", allowedModels: ["gpt-5"], explorePct: "" })).toBeNull();
    for (const bad of [{ maxInputPrice: "0" }, { maxInputPrice: "-1" }, { maxOutputPrice: "abc" }, { maxOutputPrice: "10001" }, { maxLatencyMs: "50" }, { maxLatencyMs: "1500.5" }, { maxLatencyMs: "700000" }, { allowedModels: ["BAD NAME"] }, { explorePct: "0" }, { explorePct: "11" }, { explorePct: "abc" }]) {
      expect(validateLimits({ ...emptyLimits(), ...bad }), JSON.stringify(bad)).not.toBeNull();
    }
    expect(validateLimits({ ...emptyLimits(), allowedModels: Array.from({ length: 101 }, (_, i) => `m${i}`) })).not.toBeNull();
  });
  it("reads, writes and validates the exploration share", () => {
    expect(limitsFromJson({ explore_pct: 2.5 }).explorePct).toBe("2.5");
    expect(limitsToJson({ ...emptyLimits(), explorePct: "2" })).toEqual({ explore_pct: 2 });
    expect(validateLimits({ ...emptyLimits(), explorePct: "10" })).toBeNull();
    expect(limitsFromJson({ explore_pct: -1 }).explorePct).toBe("");
  });
  it("describes", () => {
    expect(describeLimits(emptyLimits())).toBe("");
    expect(describeLimits({ maxInputPrice: "", maxOutputPrice: "15", maxLatencyMs: "2000", allowedModels: ["a"], explorePct: "" })).toBe("output up to $15 per 1M · p95 within 2000 ms · 1 allowed model");
    expect(describeLimits({ ...emptyLimits(), explorePct: "2" })).toBe("explores the runner-up on 2%");
    expect(describeLimits({ ...emptyLimits(), allowedModels: ["a", "b"] })).toBe("2 allowed models");
  });
});
