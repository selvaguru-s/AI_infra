import { describe, expect, it } from "vitest";
import type { CatalogModel, ModelRoute } from "./catalog";
import { availabilityBadges, callableChatModels, pickerModels, savedAgentModels, callableKind, retirementText, retiresInDays, unitText, filterOffers, offersOf, offerStats, orderText, paginate, pageNumbers, pinName, sortOffers, type OfferFilter } from "./models-list";

const route = (o: Partial<ModelRoute> & { provider: string }): ModelRoute => ({
  routeId: `r-${o.provider}-${o.priority ?? 1}`, providerName: o.provider.toUpperCase(), providerBadge: "XX", priority: 1, input: 1, output: 2, cached: null, region: "global", trainsOnData: false, priceVerified: true, priceUnit: "token", unitPrice: null, callable: true, ...o,
});
const model = (id: string, routes: ModelRoute[], o: Partial<CatalogModel> = {}): CatalogModel => ({
  id, name: id.toUpperCase(), vendor: "Acme", family: "f", description: null, released: null, status: "active", capabilities: { chat: true }, context: 1000, maxOutput: null, ownedByOrg: false,
  routes, fromInput: 1, fromOutput: 2, fromCached: null, lifecycle: "ga", version: null, inputs: ["text"], outputs: ["text"], maxInput: null, trainingCutoff: null, pricesVerified: true, kind: "chat", retiresAt: null, ...o,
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

describe("kinds, availability, units and retirement (C4)", () => {
  const img = model("img-a", [route({ provider: "azure-a", priceUnit: "image", unitPrice: 0.04, input: 0, output: 0, callable: false })], { kind: "image" });
  const undeployed = model("chat-b", [route({ provider: "azure-a", callable: false })]);
  const mixed = model("chat-c", [route({ provider: "azure-a", priority: 1, callable: false }), route({ provider: "azure-b", priority: 2 })]);
  const o = offersOf([gpt, img, undeployed, mixed]);
  it("filters by type, and 'all' or no type keeps everything", () => {
    const f = (kind?: string) => filterOffers(o, { ...all, kind }).map((x) => x.model.id);
    expect(f("image")).toEqual(["img-a"]);
    expect(f("all")).toHaveLength(o.length);
    expect(f(undefined)).toHaveLength(o.length);
    expect(f("tts")).toEqual([]);
  });
  it("says which kinds are served and shows text badges, not colour", () => {
    expect(callableKind("chat")).toBe(true);
    expect(callableKind("embeddings")).toBe(true);
    expect(callableKind("image")).toBe(false);
    expect(availabilityBadges(img, img.routes[0])).toEqual(["Not available yet"]);
    expect(availabilityBadges(undeployed, undeployed.routes[0])).toEqual(["Not deployed yet"]);
    expect(availabilityBadges(gpt, gpt.routes[0])).toEqual([]);
  });
  it("only deployed routes take part in the failover order", () => {
    const m = o.filter((x) => x.model.id === "chat-c").map((x) => `${x.route.provider}:${x.order}`);
    expect(m).toEqual(["azure-b:tried first", "azure-a:not tried yet"]);
  });
  it("names the unit of a non-token price", () => {
    expect(unitText(img.routes[0])).toBe("per image");
    expect(unitText({ priceUnit: "1k_chars" })).toBe("per 1K characters");
    expect(unitText({ priceUnit: "token" })).toBe("");
  });
  it("sorts non-token prices after token prices", () => {
    const names = (s: "input" | "output") => sortOffers(offersOf([img, nova]), s).map((x) => x.model.id);
    expect(names("input")).toEqual(["nova-z", "img-a"]);
    expect(names("output")).toEqual(["nova-z", "img-a"]);
  });
  it("words the retirement date", () => {
    const now = new Date("2026-11-25T10:00:00Z");
    expect(retirementText(null, now)).toBeNull();
    expect(retirementText("2027-02-15", now)).toBe("Retires 15 Feb 2027");
    expect(retirementText("2026-11-19", now)).toBe("Retired");
    expect(retirementText("2026-11-25", now)).toBe("Retires 25 Nov 2026");
    expect(retiresInDays("2026-11-26", now)).toBe(1);
  });
});

describe("callableChatModels (the Playground model list)", () => {
  const served = model("served", [route({ provider: "azure-a" })], { family: "gpt" });
  const undeployed = model("undeployed", [route({ provider: "azure-a", callable: false })], { family: "gpt" });
  const image = model("image-x", [route({ provider: "azure-a" })], { kind: "image", capabilities: { chat: false } });
  const embed = model("embed-x", [route({ provider: "azure-a" })], { kind: "embeddings", capabilities: { embeddings: true } });
  const partial = model("partial", [route({ provider: "azure-a", callable: false }), route({ provider: "azure-b", priority: 2 })], { family: "alpha" });
  it("offers only chat models that have a deployed route", () => {
    expect(callableChatModels([served, undeployed, image, embed]).map((m) => m.id)).toEqual(["served"]);
  });
  it("keeps a model when at least one of its routes is deployed", () => {
    expect(callableChatModels([undeployed, partial]).map((m) => m.id)).toEqual(["partial"]);
  });
  it("sorts by family, then id", () => {
    const a = model("b-model", [route({ provider: "p" })], { family: "zeta" });
    const b = model("a-model", [route({ provider: "p" })], { family: "zeta" });
    expect(callableChatModels([a, served, b, partial]).map((m) => m.id)).toEqual(["partial", "served", "a-model", "b-model"]);
  });
  it("is empty when nothing can be called", () => {
    expect(callableChatModels([undeployed, image])).toEqual([]);
  });
});

describe("pickerModels (every model picker) and savedAgentModels", () => {
  const served = model("b-served", [route({ provider: "p" })]);
  const served2 = model("a-served", [route({ provider: "p" })]);
  const imported = model("imported", [route({ provider: "p", callable: false })]);
  const embed = model("embed-x", [route({ provider: "p" })], { kind: "embeddings", capabilities: { embeddings: true } });
  const image = model("image-x", [route({ provider: "p" })], { kind: "image", capabilities: { chat: false } });
  const all = [served, imported, embed, image, served2];
  it("offers callable chat models only, sorted by id", () => {
    expect(pickerModels(all, { chatOnly: true }).map((m) => m.id)).toEqual(["a-served", "b-served"]);
  });
  it("offers callable embedding models too when it is not chat-only (key allowlists), never an unserved kind", () => {
    expect(pickerModels(all, { chatOnly: false }).map((m) => m.id)).toEqual(["a-served", "b-served", "embed-x"]);
  });
  it("keeps a model a saved setting already uses, even when it is not callable, and ignores empty or unknown names", () => {
    expect(pickerModels(all, { chatOnly: true, keep: ["imported", "", null, undefined, "no-such-model"] }).map((m) => m.id)).toEqual(["a-served", "b-served", "imported"]);
  });
  it("collects the models saved agents use: fixed model, backups and the allowed-models limit", () => {
    expect(savedAgentModels([
      { fixed_model: "m1", fallbacks: ["m2", "m3"], limits: { allowed_models: ["m4"], max_latency_ms: 100 } },
      { fixed_model: null, fallbacks: null, limits: null },
      { fixed_model: "m5", fallbacks: [], limits: { allowed_models: "not-a-list" } },
      {},
    ])).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });
});
