import { describe, expect, it } from "vitest";
import { bestDataset, gateSentence, type Gate, affordability, canAccept, canCancel, evaluateModel, isFinal, isPaid, ownModelFormProblem, paidSentence, priceMicro, quoteSentence, rankModels, suggestName, timelineSteps, trainingEstimate, type BaseModelOption, type DatasetStats } from "./own-models";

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

describe("paying for the quote", () => {
  it("compares the price with the balance (and says when the balance is hidden)", () => {
    expect(affordability("100", 100_000_000)).toEqual({ enough: true, price: "$100.00", balance: "$100.00" });
    expect(affordability(100.5, 100_000_000)).toMatchObject({ enough: false, price: "$100.50" });
    expect(affordability(0, 0).enough).toBe(true);
    expect(affordability(10, -5_000_000)).toMatchObject({ enough: false, balance: "$-5.00" });
    expect(affordability("10", null)).toEqual({ enough: null, price: "$10.00", balance: null });
  });
  it("turns dollars into micro-dollars without float drift", () => {
    expect(priceMicro("0.1")).toBe(100_000); expect(priceMicro(19.99)).toBe(19_990_000); expect(priceMicro(null)).toBe(0);
  });
  it("says what was charged and refunded", () => {
    expect(paidSentence({ charged_micro: null, refunded_micro: null })).toBe("");
    expect(paidSentence({ charged_micro: 0, refunded_micro: null })).toBe("This price was free: nothing was charged.");
    expect(paidSentence({ charged_micro: "100000000", refunded_micro: null })).toBe("Charged $100.00 when you accepted.");
    expect(paidSentence({ charged_micro: 100_000_000, refunded_micro: 100_000_000 })).toBe("Charged $100.00 when you accepted. Refunded $100.00 in full.");
    expect(isPaid({ charged_micro: 5, refunded_micro: null })).toBe(true);
    expect(isPaid({ charged_micro: 5, refunded_micro: 5 })).toBe(false);
    expect(isPaid({ charged_micro: 0, refunded_micro: null })).toBe(false);
  });
});

const gate = (o: Partial<Gate>): Gate => ({ status: "passed", reason: "r", own_name: "bot-v1", source_name: "gpt-5-mini", own_avg: 0.86, source_avg: "0.90", diff: -0.04, tolerance: -0.05, own_rows: 4, own_scored: 4, source_rows: 4, source_scored: 4,
  run_id: "r", run_status: "done", run_total: 8, run_done: 8, judge_model: "gpt-5-mini", ...o });
describe("gateSentence (F13)", () => {
  it("says each state in plain words", () => {
    expect(gateSentence(gate({}))).toBe("Your model passed: bot-v1 scored 0.86 and gpt-5-mini scored 0.90 on 4 held-back examples, within the difference we allow (0.05).");
    expect(gateSentence(gate({ status: "pending", run_done: 3 }))).toContain("(3 of 8 answers so far)");
    expect(gateSentence(gate({ status: "pending", run_total: null }))).not.toContain("answers so far");
    expect(gateSentence(gate({ status: "failed", reason: "the model scored 0.6 but gpt-5-mini scored 0.9 (allowed difference 0.05)" }))).toMatch(/did not pass yet: the model scored 0.6/);
    expect(gateSentence(gate({ status: "error", reason: "the check did not finish" }))).toMatch(/could not finish.*run it again/);
    expect(gateSentence(gate({ status: "overridden" }))).toMatch(/^Our team released your model after a review\. On the held-back examples bot-v1 scored 0.86/);
    expect(gateSentence(gate({ status: "overridden", own_scored: 0, own_avg: null }))).toBe("Our team released your model after a review.");
    expect(gateSentence(gate({ status: "none" }))).toMatch(/no held-back examples/);
  });
  it("never shows the operator's reason for an override (the database does not send it)", () => {
    expect(gateSentence(gate({ status: "overridden", reason: "quality is fine for this narrow use case" }))).not.toContain("narrow");
  });
});

import { asGoodPercent, shadowSentence, shadowUsage, type Shadow } from "./own-models";
const shadow = (o: Partial<Shadow> = {}): Shadow => ({ judged: 40, wins: 10, ties: 22, losses: 8, errors: 0, today: 12, cost_usd: 0.0832, since: "2026-11-27T10:00:00Z", avg_score: 0.8, enabled: true, rate: 0.02, daily_cap: 100, active: true, judge_model: "gpt-5-mini", source_model: "gpt-5-mini", ...o });
describe("shadow test words (F14)", () => {
  it("as good or better is wins plus ties over the judged ones", () => {
    expect(asGoodPercent(shadow())).toBe(80);
    expect(asGoodPercent(shadow({ judged: 0, wins: 0, ties: 0 }))).toBeNull();
    expect(asGoodPercent(shadow({ judged: 3, wins: 1, ties: 1 }))).toBe(67);
  });
  it("says the numbers, and warns when there are too few", () => {
    expect(shadowSentence(shadow())).toBe("Out of 40 replayed requests your model was better in 10, about the same in 22 and worse in 8: 80% as good or better.");
    expect(shadowSentence(shadow({ judged: 5, wins: 5, ties: 0, losses: 0 }))).toContain("too few to say much");
    expect(shadowSentence(shadow({ errors: 3 }))).toContain("3 replays could not be answered or judged and are not counted.");
  });
  it("explains the waiting and the off states", () => {
    expect(shadowSentence(shadow({ judged: 0, wins: 0, ties: 0, losses: 0 }))).toBe("No requests have been replayed yet. Once your model is delivered, about 2% of your collected gpt-5-mini requests are replayed against it, up to 100 a day.");
    expect(shadowSentence(shadow({ enabled: false }))).toBe("The shadow test is switched off for this model.");
  });
  it("says today's use and the cost", () => {
    expect(shadowUsage(shadow())).toBe("Today 12 of 100 replays. All replays so far cost $0.0832, charged to your credit.");
    expect(shadowUsage(shadow({ cost_usd: "1.5" }))).toContain("$1.50");
  });
});

import { canRollBack, rolloutButtons, rolloutDoneMessage, rolloutScoreLine, rolloutSentence, type Rollout } from "./own-models";
const ro = (o: Partial<Rollout> = {}): Rollout => ({ state: "running", pct: 25, since: "2026-11-27T10:00:00Z", model: "support-bot-v1", requested: "gpt-5-mini", ...o });
describe("rollout words and buttons (F15)", () => {
  it("says where the rollout stands", () => {
    expect(rolloutSentence(ro())).toBe("25% of the requests for gpt-5-mini go to support-bot-v1 since 27 Nov. The other 75% still go to gpt-5-mini.");
    expect(rolloutSentence(ro({ state: "full", pct: 100 }))).toBe("Every request for gpt-5-mini goes to support-bot-v1 since 27 Nov.");
    expect(rolloutSentence(ro({ state: "none", pct: 0, since: undefined }))).toContain("still goes to gpt-5-mini. Start with a small share");
    expect(rolloutSentence(ro({ state: "paused", pct: 0 }))).toContain("switched off on the Model rules page");
    expect(rolloutSentence(ro({ state: "rules", pct: 0 }))).toContain("Change or remove it there");
  });
  it("the first step is a share, 100% only after a share is running, and the current share is not offered again", () => {
    const on = (r: Rollout) => rolloutButtons(r).filter((b) => b.enabled).map((b) => b.pct);
    expect(on(ro({ state: "none", pct: 0 }))).toEqual([5, 25]);
    expect(on(ro({ pct: 5 }))).toEqual([25, 100]);
    expect(on(ro({ pct: 25 }))).toEqual([5, 100]);
    expect(on(ro({ state: "full", pct: 100 }))).toEqual([]);
    expect(on(ro({ state: "paused", pct: 0 }))).toEqual([5, 25]);
    expect(on(ro({ state: "rules", pct: 0 }))).toEqual([]);
  });
  it("rolling back is offered whenever something sends requests to the model", () => {
    expect(canRollBack(ro({ state: "none" }))).toBe(false);
    for (const state of ["running", "full", "paused", "rules"] as const) expect(canRollBack(ro({ state }))).toBe(true);
  });
  it("tells what happens when it is done, including the fallback", () => {
    expect(rolloutDoneMessage(5, "gpt-5-mini", "support-bot-v1")).toBe("5% of the requests for gpt-5-mini now go to support-bot-v1. If support-bot-v1 cannot answer, gpt-5-mini answers instead.");
    expect(rolloutDoneMessage(100, "gpt-5-mini", "support-bot-v1")).toContain("Every request for gpt-5-mini now goes to support-bot-v1.");
  });
  it("says what the monitors have judged", () => {
    expect(rolloutScoreLine("support-bot-v1", "gpt-5-mini", { n: 12, avg: 0.9 }, { n: 30, avg: 0.88 })).toBe("Judged so far: support-bot-v1 0.90 (12 judged) · gpt-5-mini 0.88 (30 judged)");
    expect(rolloutScoreLine("a-v1", "b", { n: 0, avg: null }, { n: 0, avg: null })).toBe("Judged so far: a-v1 no score yet (0 judged) · b no score yet (0 judged)");
  });
});

import { isSiblingModel, modelNameOf, rolloutPriority, titleOf, versionFacts, versionVerdict, type VersionRow } from "./own-models";
const vr = (o: Partial<VersionRow> = {}): VersionRow => ({ id: "x", version: 2, status: "live", parent_id: "p", model: "bot-v2", parent_model: "bot-v1", dataset_name: "bot-set", dataset_version: 3, train_examples: 1200, created_at: "2026-11-27T10:00:00Z",
  live_since: "2026-11-28T10:00:00Z", gate_status: "passed", own_avg: 0.95, source_avg: 0.9, source_model: "gpt-5-mini", parent_avg: 0.85, parent_scored: 6, shadow_judged: 40, shadow_wins: 10, shadow_ties: 22, rollout_state: "running", rollout_pct: 25, ...o });
describe("versions of an own model (F16)", () => {
  it("names the model by its version, and the title only from version 2", () => {
    expect(modelNameOf({ name: "bot", version: 1 })).toBe("bot-v1");
    expect(modelNameOf({ name: "bot", version: 12 })).toBe("bot-v12");
    expect(titleOf({ name: "bot", version: 1 })).toBe("bot");
    expect(titleOf({ name: "bot", version: 2 })).toBe("bot (version 2)");
  });
  it("a newer version's rule goes ahead of the older one's (lower number first) and never below 10", () => {
    expect([1, 2, 3, 9, 10, 20].map(rolloutPriority)).toEqual([100, 90, 80, 20, 10, 10]);
  });
  it("only other versions of the same name are siblings (names with dots and other names are not)", () => {
    expect(isSiblingModel("bot-v1", "bot", "bot-v2")).toBe(true);
    expect(isSiblingModel("bot-v2", "bot", "bot-v2")).toBe(false);
    expect(isSiblingModel("bot-v1", "bot.x", "bot.x-v2")).toBe(false);
    expect(isSiblingModel("bot.x-v1", "bot.x", "bot.x-v2")).toBe(true);
    expect(isSiblingModel("botx-v1", "bot", "bot-v2")).toBe(false);
    expect(isSiblingModel("bot-v1-extra", "bot", "bot-v2")).toBe(false);
    expect(isSiblingModel("gpt-5-mini", "bot", "bot-v2")).toBe(false);
  });
  it("one line per version for the table", () => {
    const f = versionFacts(vr());
    expect(f).toEqual({ name: "bot-v2", status: "Live", dataset: "bot-set v3, 1,200 examples", check: "0.95 against gpt-5-mini 0.90, bot-v1 0.85", shadow: "80% as good or better (40 replays)", rollout: "25% of requests" });
    expect(versionFacts(vr({ own_avg: null, shadow_judged: 0, rollout_state: null, status: "retired", parent_scored: 0 }))).toMatchObject({ check: "no check", shadow: "not tested yet", rollout: "-" });
    expect(versionFacts(vr({ rollout_state: "full" })).rollout).toBe("all requests");
    expect(versionFacts(vr({ rollout_state: "none" })).rollout).toBe("none");
  });
  it("says how the newest version did against the one before it", () => {
    expect(versionVerdict(vr())).toBe("bot-v2 scored 0.95 and bot-v1 scored 0.85 on the same held-back examples: better by 0.10.");
    expect(versionVerdict(vr({ own_avg: 0.8 }))).toContain("worse by 0.05");
    expect(versionVerdict(vr({ own_avg: 0.851 }))).toBe("bot-v2 scored the same as bot-v1 on the held-back examples (0.85).");
    expect(versionVerdict(vr({ parent_model: null }))).toBeNull();
    expect(versionVerdict(vr({ parent_scored: 0 }))).toBeNull();
  });
  it("the rollout words name the older version when it serves the rest", () => {
    const r: Rollout = { state: "running", pct: 25, since: "2026-11-27T10:00:00Z", model: "bot-v2", requested: "gpt-5-mini" };
    expect(rolloutSentence(r, "bot-v1")).toBe("25% of the requests for gpt-5-mini go to bot-v2 since 27 Nov. The other 75% still go to bot-v1.");
    expect(rolloutSentence({ ...r, state: "none", pct: 0, since: undefined }, "bot-v1")).toContain("still goes to bot-v1. Start with");
    expect(rolloutDoneMessage(25, "gpt-5-mini", "bot-v2", "bot-v1")).toBe("25% of the requests for gpt-5-mini now go to bot-v2; the rest still go to bot-v1. If bot-v2 cannot answer, gpt-5-mini answers instead.");
    expect(rolloutDoneMessage(100, "gpt-5-mini", "bot-v2", "bot-v1")).toContain("bot-v1 serves them again");
  });
});

describe("bestDataset", () => {
  const ds = (id: string, trainExamples: number, created_at: string) => ({ id, created_at, stats: { trainExamples } });
  it("picks the dataset with the most training examples, the newest on a tie", () => {
    expect(bestDataset([ds("empty", 0, "2026-11-28"), ds("small", 23, "2026-11-28"), ds("big", 120, "2026-11-01")])?.id).toBe("big");
    expect(bestDataset([ds("old", 50, "2026-11-01"), ds("new", 50, "2026-11-20")])?.id).toBe("new");
  });
  it("never picks an empty dataset while a usable one exists, and returns the first when all are empty", () => {
    expect(bestDataset([ds("empty", 0, "2026-11-28"), ds("one", 1, "2026-01-01")])?.id).toBe("one");
    expect(bestDataset([ds("a", 0, "2026-01-01"), ds("b", 0, "2026-02-01")])?.id).toBe("b");
    expect(bestDataset([])).toBeUndefined();
  });
});
