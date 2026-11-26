import { describe, expect, it } from "vitest";
import { canAccept, canCancel, evaluateModel, isFinal, ownModelFormProblem, quoteSentence, rankModels, suggestName, timelineSteps, trainingEstimate, type BaseModelOption, type DatasetStats } from "./own-models";

const m = (o: Partial<BaseModelOption> & { id: string }): BaseModelOption => ({ display_name: o.id, hf_repo: `x/${o.id}`, family: null, params_b: 7, context_length: 32768, good_for: [], min_examples: 100, max_examples: 20000,
  license: "MIT", license_url: "https://x.com/l", train_price_usd_per_1k: 2, input_price_per_1m: 0.2, output_price_per_1m: 0.4, ...o });
const stats: DatasetStats = { trainExamples: 500, heldOut: 50, tokensP95: 800, useCases: ["support"] };

describe("evaluateModel", () => {
  it("explains why a model does not fit", () => {
    expect(evaluateModel(m({ id: "a", min_examples: 1000 }), stats, "cheaper").problems).toEqual(["needs at least 1,000 training examples, your dataset has 500"]);
    expect(evaluateModel(m({ id: "a", max_examples: 300 }), stats, "cheaper").problems[0]).toMatch(/takes at most 300/);
    const ctx = evaluateModel(m({ id: "a", context_length: 512 }), { ...stats, tokensP95: 800 }, "cheaper");
    expect(ctx.fits).toBe(false);
    expect(ctx.problems[0]).toBe("its context (512 tokens) is shorter than your longer examples (about 1,000 tokens)");
  });
  it("fits when the numbers work, and skips the context check when it is unknown", () => {
    expect(evaluateModel(m({ id: "a" }), stats, "cheaper").fits).toBe(true);
    expect(evaluateModel(m({ id: "a", context_length: null }), stats, "cheaper").fits).toBe(true);
    expect(evaluateModel(m({ id: "a", context_length: 256 }), { ...stats, tokensP95: null }, "cheaper").fits).toBe(true);
  });
  it("small models suit cheaper/faster, large ones suit better, a matching use case adds points", () => {
    const small = m({ id: "s", params_b: 3 }), big = m({ id: "b", params_b: 27 });
    expect(evaluateModel(small, stats, "cheaper").score).toBeGreaterThan(evaluateModel(big, stats, "cheaper").score);
    expect(evaluateModel(big, stats, "better").score).toBeGreaterThan(evaluateModel(small, stats, "better").score);
    expect(evaluateModel(m({ id: "c", good_for: ["support"] }), stats, "cheaper").score).toBeGreaterThan(evaluateModel(m({ id: "d", good_for: ["math"] }), stats, "cheaper").score);
    expect(evaluateModel(m({ id: "c", good_for: ["support"] }), stats, "cheaper").reasons).toContain("made for support");
  });
});

describe("rankModels", () => {
  const list = [m({ id: "big", params_b: 27, display_name: "Big" }), m({ id: "tiny", params_b: 1.5, display_name: "Tiny" }), m({ id: "toofew", params_b: 3, min_examples: 5000, display_name: "Too few" })];
  it("recommends the best fitting model for the goal and puts models that do not fit last", () => {
    const cheap = rankModels(list, stats, "cheaper");
    expect(cheap.map((x) => x.model.id)).toEqual(["tiny", "big", "toofew"]);
    expect(cheap.map((x) => x.recommended)).toEqual([true, false, false]);
    const better = rankModels(list, stats, "better");
    expect(better[0].model.id).toBe("big");
    expect(better[0].recommended).toBe(true);
  });
  it("recommends nothing when no model fits", () => {
    const r = rankModels([m({ id: "a", min_examples: 5000 })], stats, "cheaper");
    expect(r[0].recommended).toBe(false);
    expect(rankModels([], stats, "cheaper")).toEqual([]);
  });
});

describe("estimates and names", () => {
  it("estimates the training price from the suggested price per 1,000 examples", () => {
    expect(trainingEstimate(m({ id: "a", train_price_usd_per_1k: "2.5" }), 1200)).toBe(3);
    expect(trainingEstimate(m({ id: "a", train_price_usd_per_1k: 0 }), 5000)).toBe(0);
  });
  it("turns a dataset name into a model name", () => {
    expect(suggestName("Support Bot v2")).toBe("support-bot-v2");
    expect(suggestName("  ")).toBe("my-model");
    expect(suggestName("***")).toBe("my-model");
    expect(suggestName("x".repeat(100)).length).toBe(60);
  });
  it("checks the form in plain words", () => {
    const ok = { datasetId: "d", baseId: "b", sourceModel: "gpt-5-mini", goal: "cheaper" as const, name: "support-bot", note: "" };
    expect(ownModelFormProblem(ok)).toBeNull();
    expect(ownModelFormProblem({ ...ok, datasetId: "" })).toMatch(/dataset/);
    expect(ownModelFormProblem({ ...ok, baseId: "" })).toMatch(/base model/);
    expect(ownModelFormProblem({ ...ok, sourceModel: "" })).toMatch(/replace/);
    expect(ownModelFormProblem({ ...ok, name: "Bad Name" })).toMatch(/lowercase/);
    expect(ownModelFormProblem({ ...ok, note: "x".repeat(1001) })).toMatch(/1,000/);
  });
});

describe("status helpers", () => {
  it("marks where a request is on the happy path", () => {
    expect(timelineSteps("quoted", ["requested", "quoted"]).map((s) => s.state)).toEqual(["done", "current", "todo", "todo", "todo", "todo"]);
    expect(timelineSteps("live", []).map((s) => s.state)).toEqual(["done", "done", "done", "done", "done", "current"]);
  });
  it("a request that ended another way keeps only the steps it reached", () => {
    expect(timelineSteps("cancelled", ["requested", "quoted"]).map((s) => s.state)).toEqual(["done", "done", "todo", "todo", "todo", "todo"]);
    expect(timelineSteps("retired", ["requested", "quoted", "accepted", "training", "delivered", "live"]).every((s) => s.state === "done")).toBe(true);
  });
  it("knows what the customer may do", () => {
    expect([canCancel("requested"), canCancel("quoted"), canCancel("accepted"), canCancel("training"), canCancel("live")]).toEqual([true, true, true, false, false]);
    expect([canAccept("quoted"), canAccept("requested"), canAccept("accepted")]).toEqual([true, false, false]);
    expect([isFinal("cancelled"), isFinal("rejected"), isFinal("failed"), isFinal("retired"), isFinal("live")]).toEqual([true, true, true, true, false]);
  });
  it("writes the quote in words", () => {
    expect(quoteSentence({ train_price_usd: "100", input_price_per_1m: "0.4", output_price_per_1m: 1.2 })).toBe("Training $100.00 once, then $0.40 per 1M input tokens and $1.20 per 1M output tokens.");
    expect(quoteSentence({ train_price_usd: null, input_price_per_1m: null, output_price_per_1m: null })).toBe("");
  });
});
