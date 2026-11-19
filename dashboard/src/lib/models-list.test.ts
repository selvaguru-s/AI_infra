import { describe, expect, it } from "vitest";
import type { CatalogModel, ModelRoute } from "./catalog";
import { filterOffers, offersOf, offerStats, orderText, paginate, pageNumbers, pinName, sortOffers, type OfferFilter } from "./models-list";

const route = (o: Partial<ModelRoute> & { provider: string }): ModelRoute => ({
  routeId: `r-${o.provider}-${o.priority ?? 1}`, providerName: o.provider.toUpperCase(), providerBadge: "XX", priority: 1, input: 1, output: 2, cached: null, region: "global", trainsOnData: false, priceVerified: true, ...o,
});
const model = (id: string, routes: ModelRoute[], o: Partial<CatalogModel> = {}): CatalogModel => ({
  id, name: id.toUpperCase(), vendor: "Acme", family: "f", description: null, released: null, status: "active", capabilities: { chat: true }, context: 1000, maxOutput: null, ownedByOrg: false,
  routes, fromInput: 1, fromOutput: 2, fromCached: null, lifecycle: "ga", version: null, inputs: ["text"], outputs: ["text"], maxInput: null, trainingCutoff: null, pricesVerified: true, ...o,
});
const all: OfferFilter = { q: "", vendor: "all", stage: "all", caps: [], provider: "all" };

const gpt = model("gpt-x", [route({ provider: "openai", priority: 2, input: 5 }), route({ provider: "azure-openai", priority: 1, input: 4 })], { capabilities: { chat: true, vision: true }, context: 2000, released: "2026-02-01" });
const claude = model("claude-y", [route({ provider: "anthropic", priority: 1, input: 3 }), route({ provider: "bedrock", priority: 2, input: 3.2 })], { capabilities: { chat: true, tools: true }, vendor: "Anthropic", released: "2026-03-01", lifecycle: "preview" });
const nova = model("nova-z", [route({ provider: "bedrock", priority: 1, input: 0.1 })], { vendor: "Amazon", context: 300000 });

describe("offers", () => {
  it("makes one row per model and provider, in failover order, with a stable key", () => {
    const o = offersOf([gpt, claude, nova]);
    expect(o.map((x) => `${x.model.id}@${x.route.provider}:${x.order}`)).toEqual([
      "gpt-x@azure-openai:tried first", "gpt-x@openai:fallback #1", "claude-y@anthropic:tried first", "claude-y@bedrock:fallback #1", "nova-z@bedrock:tried first",
    ]);
    expect(new Set(o.map((x) => x.key)).size).toBe(5);
    expect(orderText(0)).toBe("tried first");
    expect(orderText(3)).toBe("fallback #3");
  });
  it("names what a caller writes to pick the provider", () => {
    const o = offersOf([claude]);
    expect(pinName(o[1])).toBe("bedrock/claude-y");
  });
  it("filters by text (model, vendor, provider name), vendor, stage, abilities and provider", () => {
    const o = offersOf([gpt, claude, nova]);
    const f = (p: Partial<OfferFilter>) => filterOffers(o, { ...all, ...p }).map((x) => `${x.model.id}@${x.route.provider}`);
    expect(f({ q: "BEDROCK" })).toEqual(["claude-y@bedrock", "nova-z@bedrock"]);
    expect(f({ q: "anthropic" })).toEqual(["claude-y@anthropic", "claude-y@bedrock"]); // the vendor matches both of its offers
    expect(f({ provider: "bedrock" })).toEqual(["claude-y@bedrock", "nova-z@bedrock"]);
    expect(f({ vendor: "Amazon" })).toEqual(["nova-z@bedrock"]);
    expect(f({ stage: "preview" })).toEqual(["claude-y@anthropic", "claude-y@bedrock"]);
    expect(f({ caps: ["vision"] })).toEqual(["gpt-x@azure-openai", "gpt-x@openai"]);
    expect(f({ caps: ["vision", "tools"] })).toEqual([]);
    expect(f({ q: "zzz" })).toEqual([]);
  });
  it("sorts by model, provider, price, context and release date (ties by name)", () => {
    const o = offersOf([gpt, claude, nova]);
    const s = (k: Parameters<typeof sortOffers>[1]) => sortOffers(o, k).map((x) => `${x.model.id}@${x.route.provider}`);
    expect(s("model")[0]).toBe("claude-y@anthropic");
    expect(s("provider")[0]).toBe("claude-y@anthropic");            // ANTHROPIC < AZURE-OPENAI < BEDROCK < OPENAI
    expect(s("provider").slice(-1)[0]).toBe("gpt-x@openai");
    expect(s("input")[0]).toBe("nova-z@bedrock");
    expect(s("input").slice(-1)[0]).toBe("gpt-x@openai");
    expect(s("context")[0]).toBe("nova-z@bedrock");
    expect(s("newest")[0]).toBe("claude-y@anthropic");
  });
  it("counts models, providers, offers and abilities", () => {
    expect(offerStats([gpt, claude, nova], offersOf([gpt, claude, nova]))).toEqual([["Models", 3], ["Providers", 4], ["Offers", 5], ["Vision", 1], ["Tool calling", 1]]);
  });
});

describe("paging", () => {
  const list = Array.from({ length: 120 }, (_, i) => i);
  it("cuts a page, clamps a bad page number and reports the totals", () => {
    expect(paginate(list, 1)).toMatchObject({ page: 1, pages: 3, total: 120 });
    expect(paginate(list, 1).items).toHaveLength(50);
    expect(paginate(list, 3).items).toEqual(list.slice(100));
    expect(paginate(list, 99).page).toBe(3);
    expect(paginate(list, 0).page).toBe(1);
    expect(paginate(list, NaN).page).toBe(1);
    expect(paginate([], 1)).toMatchObject({ items: [], page: 1, pages: 1, total: 0 });
  });
  it("shows few page buttons with gaps for long lists", () => {
    expect(pageNumbers(1, 3)).toEqual([1, 2, 3]);
    expect(pageNumbers(1, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pageNumbers(1, 20)).toEqual([1, 2, "…", 19, 20]);
    expect(pageNumbers(10, 20)).toEqual([1, 2, "…", 9, 10, 11, "…", 19, 20]);
    expect(pageNumbers(20, 20)).toEqual([1, 2, "…", 19, 20]);
    expect(pageNumbers(4, 9)).toEqual([1, 2, 3, 4, 5, "…", 8, 9]);
  });
});
