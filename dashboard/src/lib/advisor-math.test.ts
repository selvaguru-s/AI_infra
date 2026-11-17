import { describe, expect, it } from "vitest";
import { buildCards, projectCost, totalSavings, type Line, type Price, type Score } from "./advisor-math";

const line = (o: Partial<Line> = {}): Line => ({ useCase: "classification", model: "big", requested: "big", requests: 1000, promptTokens: 1_000_000, completionTokens: 100_000, costUsd: 10, ...o });
const price = (model: string, input: number, output: number, o: Partial<Price> = {}): Price => ({ model, input, output, vision: true, tools: true, ...o });
const score = (model: string, quality: number, o: Partial<Score> = {}): Score => ({ model, task: "classification", quality, samples: 0, source: "baseline", verified: false, ...o });
// big costs 1M in x $5 + 0.1M out x $15 = $6.50 at list price
const PRICES = [price("big", 5, 15), price("small", 1, 3), price("mid", 3, 9), price("pricey", 10, 30)];
const own = (model: string, quality: number, samples = 60) => score(model, quality, { samples, source: "tenant" });

describe("projectCost", () => {
  it("is tokens times the per-million price", () => expect(projectCost(line(), price("x", 5, 15))).toBeCloseTo(6.5, 9));
});

describe("the spec's example: a frontier model for ticket tagging", () => {
  it("quality 0.93 vs 0.94 at about a fifth of the cost: save about 80%", () => {
    const [c] = buildCards([line()], PRICES, [own("big", 0.94), score("small", 0.93), score("mid", 0.5), score("pricey", 0.95)]);
    expect(c.status).toBe("ok");
    expect(c.options.map((o) => o.model)).toEqual(["small"]);
    expect(c.options[0].kind).toBe("cheaper");
    expect(c.options[0].savingsPct).toBeCloseTo(1 - 1.3 / 6.5, 9); // 0.8
    expect(c.options[0].savingsUsd).toBeCloseTo(8, 9); // of the $10 actually spent
    expect(c.options[0].measured).toBe(false); // an estimate from our baseline until the tenant evaluates it
  });
});

describe("the rules", () => {
  it("cheaper: exactly 0.02 lower is allowed, more is not; exactly 30% cheaper is allowed, less is not", () => {
    const at = (q: number, p: Price) => buildCards([line()], [price("big", 5, 15), p], [own("big", 0.9), score(p.model, q)])[0].options.length;
    expect(at(0.88, price("x", 1, 3))).toBe(1);
    expect(at(0.8799, price("x", 1, 3))).toBe(0);
    expect(at(0.9, price("x", 3.5, 10.5))).toBe(1); // exactly 70% of the cost
    expect(at(0.9, price("x", 3.6, 10.8))).toBe(0); // 72%
  });
  it("better: +0.05 at a similar cost (up to 10% more), not at double the cost", () => {
    const at = (q: number, p: Price) => buildCards([line()], [price("big", 5, 15), p], [own("big", 0.8), score(p.model, q)])[0].options;
    expect(at(0.85, price("x", 5.5, 16.5))[0].kind).toBe("better");
    expect(at(0.85, price("x", 5.5, 16.5))[0].savingsUsd).toBeCloseTo(-1, 9);
    expect(at(0.849, price("x", 5, 15))).toHaveLength(0);
    expect(at(0.95, price("x", 10, 30))).toHaveLength(0);
  });
  it("a model that is both cheaper and clearly better is offered as the cheaper option", () => {
    const [c] = buildCards([line()], PRICES, [own("big", 0.8), score("small", 0.95)]);
    expect(c.options).toHaveLength(1);
    expect(c.options[0].kind).toBe("cheaper");
  });
  it("orders options (cheaper by savings, then better by gain) and shows at most three", () => {
    const prices = [price("big", 5, 15), price("a", 1, 3), price("b", 2, 6), price("c", 0.5, 1.5), price("d", 5, 15.1), price("e", 5, 15)];
    const [c] = buildCards([line()], prices, [own("big", 0.8), score("a", 0.8), score("b", 0.8), score("c", 0.79), score("d", 0.9), score("e", 0.86)]);
    expect(c.options.map((o) => o.model)).toEqual(["c", "a", "b"]);
    const [c2] = buildCards([line()], [price("big", 5, 15), price("d", 5, 15.1), price("e", 5, 15)], [own("big", 0.8), score("d", 0.9), score("e", 0.86)]);
    expect(c2.options.map((o) => o.model)).toEqual(["d", "e"]);
  });
  it("never suggests the current model, or a model without the capability the use case needs", () => {
    const prices = [price("big", 5, 15), price("blind", 1, 3, { vision: false }), price("notools", 1, 3, { tools: false }), price("ok", 1, 3)];
    const sc = (task: string) => [own("big", 0.9), score("blind", 0.9), score("notools", 0.9), score("ok", 0.9)].map((s) => ({ ...s, task }));
    expect(buildCards([line({ useCase: "vision" })], prices, sc("vision"))[0].options.map((o) => o.model)).toEqual(["notools", "ok"]);
    expect(buildCards([line({ useCase: "tool_use" })], prices, sc("tool_use"))[0].options.map((o) => o.model)).toEqual(["blind", "ok"]);
  });
});

describe("only act on enough data (D8)", () => {
  it("needs 30 of the tenant's own samples on the current model", () => {
    const [c] = buildCards([line()], PRICES, [own("big", 0.94, 29), score("small", 0.93)]);
    expect(c.status).toBe("insufficient");
    expect(c.options).toEqual([]);
    expect(c.samples).toBe(29);
    expect(buildCards([line()], PRICES, [own("big", 0.94, 30), score("small", 0.93)])[0].status).toBe("ok");
  });
  it("a baseline-only score for the current model is not enough", () => {
    const [c] = buildCards([line()], PRICES, [score("big", 0.94), score("small", 0.93)]);
    expect(c.status).toBe("insufficient");
    expect(c.samples).toBe(0);
  });
  it("marks an option as measured only with 30 samples of its own", () => {
    const [c] = buildCards([line()], PRICES, [own("big", 0.94), own("small", 0.93, 30)]);
    expect(c.options[0].measured).toBe(true);
    expect(buildCards([line()], PRICES, [own("big", 0.94), own("small", 0.93, 5)])[0].options[0].measured).toBe(false);
  });
  it("a model with no score at all is unscored", () => expect(buildCards([line()], PRICES, [score("small", 0.9)])[0].status).toBe("unscored"));
});

describe("details", () => {
  it("skips tiny use cases, uses the model's general score when the task has none, and treats no label as general", () => {
    expect(buildCards([line({ requests: 19 })], PRICES, [own("big", 0.9)])).toEqual([]);
    const g = (model: string, q: number, tenant = false): Score => ({ model, task: "general", quality: q, samples: tenant ? 60 : 0, source: tenant ? "tenant" : "baseline", verified: false });
    const [c] = buildCards([line({ useCase: "" })], PRICES, [g("big", 0.9, true), g("small", 0.9)]);
    expect(c.options[0].model).toBe("small");
    const [c2] = buildCards([line({ useCase: "code" })], PRICES, [g("big", 0.9, true), g("small", 0.9)]); // no code row: falls back to general
    expect(c2.options[0].model).toBe("small");
  });
  it("has no options when the current model has no price or nothing was spent", () => {
    expect(buildCards([line()], [price("small", 1, 3)], [own("big", 0.9), score("small", 0.9)])[0].status).toBe("no-options");
    expect(buildCards([line({ costUsd: 0 })], PRICES, [own("big", 0.9), score("small", 0.9)])[0].status).toBe("no-options");
  });
  it("sorts cards with a saving first, then those needing an eval; totals count only the best cheaper option per card", () => {
    const cards = buildCards([line({ useCase: "code", model: "mid", requested: "mid" }), line({ useCase: "qa" }), line({ useCase: "classification" })], PRICES,
      [{ ...own("big", 0.9), task: "classification" }, { ...score("small", 0.9), task: "classification" }, { ...own("mid", 0.9), task: "code" }, { ...score("small", 0.9), task: "code" }]);
    expect(cards.map((c) => [c.useCase, c.status])).toEqual([["classification", "ok"], ["code", "ok"], ["qa", "unscored"]]); // saves $8 vs about $6.7
    expect(cards[0].status).toBe("ok");
    expect(cards[cards.length - 1].useCase).toBe("qa");
    expect(totalSavings(cards)).toBeCloseTo(cards.filter((c) => c.status === "ok").reduce((s, c) => s + c.options[0].savingsUsd, 0), 9);
  });
});
