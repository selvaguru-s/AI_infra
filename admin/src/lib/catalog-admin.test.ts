import { describe, expect, it } from "vitest";
import {
  changedPriceRows, customerPriceText, isTokenRoute, priceEditOf, priceEditProblem, pricePatch, validatePricePatch,
  emptyOfferForm, emptyProviderForm, envNames, filterOffers, moveId, offerCounts, offerPatch, offerToForm, offersByModel, orderLabel, providerPatch, priceText,
  validateOfferForm, validateProviderForm, type AdminRoute,
} from "./catalog-admin";

const route = (o: Partial<AdminRoute>): AdminRoute => ({
  id: "r", model: "gpt-x", provider: "openai", provider_model_id: "gpt-x", priority: 1, input_price: 1, output_price: 2, cached_input_price: null, region: "global",
  trains_on_data: false, enabled: true, verified_at: null, ...o,
});

describe("provider form", () => {
  const ok = { ...emptyProviderForm(), id: "acme-ai", displayName: "Acme AI" };
  it("accepts a normal provider and refuses the usual mistakes with a plain sentence", () => {
    expect(validateProviderForm(ok, true)).toBeNull();
    expect(validateProviderForm({ ...ok, id: "Acme AI" }, true)).toMatch(/lowercase/);
    expect(validateProviderForm({ ...ok, id: "x".repeat(41) }, true)).toMatch(/at most 40/);
    expect(validateProviderForm({ ...ok, displayName: "  " }, true)).toMatch(/name/);
    expect(validateProviderForm({ ...ok, badge: "TOOLONG" }, true)).toMatch(/1 to 3/);
    expect(validateProviderForm({ ...ok, website: "http://x.example.com" }, true)).toMatch(/https/);
    expect(validateProviderForm({ ...ok, sort: "1.5" }, true)).toMatch(/whole number/);
    expect(validateProviderForm({ ...ok, notes: "x".repeat(501) }, true)).toMatch(/500/);
  });
  it("does not check the id when editing (it cannot change)", () => {
    expect(validateProviderForm({ ...ok, id: "" }, false)).toBeNull();
  });
  it("builds a patch with the badge only when one was typed (the database picks a default otherwise)", () => {
    expect(providerPatch(ok, true)).toEqual({ display_name: "Acme AI", website: null, notes: null, enabled: true, sort: 100, adapter: "azure" });
    expect(providerPatch(ok, false)).not.toHaveProperty("adapter"); // the adapter is set on creation only
    expect(providerPatch({ ...ok, badge: " AC ", website: "https://a.example.com" }, true)).toMatchObject({ badge: "AC", website: "https://a.example.com" });
  });
});

describe("offer form", () => {
  const ok = { ...emptyOfferForm(), model: "gpt-x", provider: "bedrock", providerModelId: "us.x-v1:0", input: "1.5", output: "3" };
  it("accepts a normal offer, with or without a cached price", () => {
    expect(validateOfferForm(ok, true)).toBeNull();
    expect(validateOfferForm({ ...ok, cached: "0.15" }, true)).toBeNull();
  });
  it("refuses a missing model or provider only when adding", () => {
    expect(validateOfferForm({ ...ok, model: "" }, true)).toMatch(/model/);
    expect(validateOfferForm({ ...ok, provider: "" }, true)).toMatch(/provider/);
    expect(validateOfferForm({ ...ok, model: "", provider: "" }, false)).toBeNull();
  });
  it("refuses bad provider ids, prices and regions", () => {
    expect(validateOfferForm({ ...ok, providerModelId: "has space" }, true)).toMatch(/own id/);
    expect(validateOfferForm({ ...ok, providerModelId: "" }, true)).toMatch(/own id/);
    for (const bad of ["", "abc", "-1", "10001", "NaN", "Infinity"]) expect(validateOfferForm({ ...ok, input: bad }, true), `input ${bad}`).toMatch(/Prices are USD/);
    expect(validateOfferForm({ ...ok, output: "" }, true)).toMatch(/Prices are USD/);
    expect(validateOfferForm({ ...ok, cached: "-0.1" }, true)).toMatch(/Prices are USD/);
    expect(validateOfferForm({ ...ok, region: "US East" }, true)).toMatch(/region/);
  });
  it("sends model and provider only when creating, and always says whether the price was checked", () => {
    expect(offerPatch(ok, true)).toEqual({ model: "gpt-x", provider: "bedrock", provider_model_id: "us.x-v1:0", input_price: 1.5, output_price: 3, cached_input_price: null, region: "global", trains_on_data: false, enabled: true, verified: false });
    const edit = offerPatch({ ...ok, verified: true, cached: "0.5" }, false);
    expect(edit).not.toHaveProperty("model");
    expect(edit).not.toHaveProperty("provider");
    expect(edit).toMatchObject({ verified: true, cached_input_price: 0.5 });
  });
  it("fills the edit form from a route", () => {
    expect(offerToForm(route({ id: "a", cached_input_price: "0.25", verified_at: "2026-01-01T00:00:00Z", provider_model_id: "dep" }))).toMatchObject({ providerModelId: "dep", cached: "0.25", verified: true, input: "1", enabled: true });
  });
});

describe("order, filters and counts", () => {
  const a = route({ id: "a", provider: "azure-openai", priority: 1 });
  const b = route({ id: "b", provider: "openai", priority: 2, enabled: false });
  const c = route({ id: "c", provider: "bedrock", priority: 3 });
  it("groups a model's offers in failover order", () => {
    const m = offersByModel([c, a, b, route({ id: "z", model: "other", priority: 1 })]);
    expect(m.get("gpt-x")!.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(m.get("other")!.map((r) => r.id)).toEqual(["z"]);
  });
  it("labels the order among the offers that are ON, and says 'off' for the others", () => {
    const sib = [a, b, c];
    expect(orderLabel(a, sib)).toBe("tried first");
    expect(orderLabel(b, sib)).toBe("off");
    expect(orderLabel(c, sib)).toBe("fallback #1"); // b is off, so c is the first fallback
    expect(orderLabel(route({ id: "solo" }), [route({ id: "solo" })])).toBe("tried first");
  });
  it("filters by text (model, name, provider, provider id), provider and state", () => {
    const rs = [a, b, c, route({ id: "d", model: "claude", provider: "anthropic", provider_model_id: "claude-s", verified_at: "2026-01-01" })];
    const names = new Map([["claude", "Claude Sonnet"]]);
    expect(filterOffers(rs, { q: "sonnet", provider: "", state: "all" }, names).map((r) => r.id)).toEqual(["d"]);
    expect(filterOffers(rs, { q: "", provider: "openai", state: "all" }).map((r) => r.id)).toEqual(["b"]);
    expect(filterOffers(rs, { q: "", provider: "", state: "off" }).map((r) => r.id)).toEqual(["b"]);
    expect(filterOffers(rs, { q: "", provider: "", state: "on" }).map((r) => r.id)).toEqual(["a", "c", "d"]);
    expect(filterOffers(rs, { q: "", provider: "", state: "unverified" }).map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(filterOffers(rs, { q: "GPT-X", provider: "", state: "all" })).toHaveLength(3);
    expect(filterOffers(rs, { q: "zzz", provider: "", state: "all" })).toEqual([]);
  });
  it("moves one id up or down and stops at the ends", () => {
    expect(moveId(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveId(["a", "b", "c"], "a", 1)).toEqual(["b", "a", "c"]);
    expect(moveId(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(moveId(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
    expect(moveId(["a", "b"], "zzz", 1)).toEqual(["a", "b"]);
  });
  it("counts offers per provider (on / total) and formats prices", () => {
    expect(offerCounts([a, b, c, route({ id: "e", provider: "openai" })])).toEqual({ "azure-openai": { total: 1, on: 1 }, openai: { total: 2, on: 1 }, bedrock: { total: 1, on: 1 } });
    expect(priceText(0.15)).toBe("$0.15");
    expect(priceText("2.500000")).toBe("$2.5");
    expect(priceText(null)).toBe("—");
  });
});

import {
  actionWord, canUndo, capabilityList, changedFields, emptyModelForm, isCurrentState, modelPatch, modelToForm, orderText, showValue, validateAliasForm, validateModelForm,
  type AdminModel, type Change,
} from "./catalog-admin";

const model = (o: Partial<AdminModel> = {}): AdminModel => ({
  id: "m1", public_name: "gpt-x", display_name: "GPT X", vendor: "Acme", family: "gpt", description: "d", released_at: "2026-01-02", status: "active", lifecycle: "ga", version: null,
  capabilities: { chat: true, tools: true, vision: false }, context_length: 128000, max_output_tokens: 4096, max_input_tokens: null, input_modalities: ["text", "image"], output_modalities: ["text"],
  training_cutoff: null, enabled: true, ...o,
});

describe("model form", () => {
  const ok = { ...emptyModelForm(), name: "gpt-y", displayName: "GPT Y", context: "128000" };
  it("accepts a normal model and explains each mistake in plain words", () => {
    expect(validateModelForm(ok, true)).toBeNull();
    expect(validateModelForm({ ...ok, name: "Has Space" }, true)).toMatch(/lowercase/);
    expect(validateModelForm({ ...ok, name: "with/slash" }, true)).toMatch(/slashes/);
    expect(validateModelForm({ ...ok, displayName: " " }, true)).toMatch(/display name/);
    for (const bad of ["", "0", "abc", "1.5", "-3"]) expect(validateModelForm({ ...ok, context: bad }, true), `context ${bad}`).toMatch(/context size/);
    expect(validateModelForm({ ...ok, maxOutput: "x" }, true)).toMatch(/Maximum input and output/);
    expect(validateModelForm({ ...ok, released: "31/03/2026" }, true)).toMatch(/2026-03-31/);
    expect(validateModelForm({ ...ok, inputs: [] }, true)).toMatch(/at least one input/);
    expect(validateModelForm({ ...ok, description: "x".repeat(1001) }, true)).toMatch(/1000/);
  });
  it("does not check the name when editing, and optional numbers may stay empty", () => {
    expect(validateModelForm({ ...ok, name: "", maxInput: "", maxOutput: "" }, false)).toBeNull();
  });
  it("builds a complete patch: empty text becomes null, every capability is sent as true or false", () => {
    const p = modelPatch({ ...ok, vendor: " Acme ", family: "", capabilities: { chat: true, vision: true }, maxOutput: "4096" });
    expect(p).toMatchObject({ display_name: "GPT Y", vendor: "Acme", family: null, context_length: 128000, max_output_tokens: 4096, max_input_tokens: null, enabled: true, lifecycle: "ga" });
    expect(p.capabilities).toEqual({ chat: true, streaming: false, tools: false, vision: true, json: false, reasoning: false, embeddings: false });
    expect(p).not.toHaveProperty("name");
  });
  it("fills the form from a model and lists its capabilities", () => {
    const f = modelToForm(model());
    expect(f).toMatchObject({ name: "gpt-x", context: "128000", maxInput: "", maxOutput: "4096", released: "2026-01-02", inputs: ["text", "image"] });
    expect(capabilityList(model())).toEqual(["chat", "tools"]);
  });
});

describe("alias form", () => {
  it("checks the alias only when new, and needs a model", () => {
    expect(validateAliasForm("gpt-nick", "gpt-x", true)).toBeNull();
    expect(validateAliasForm("Bad Alias", "gpt-x", true)).toMatch(/lowercase/);
    expect(validateAliasForm("a/b", "gpt-x", true)).toMatch(/slashes/);
    expect(validateAliasForm("", "gpt-x", false)).toBeNull();
    expect(validateAliasForm("gpt-nick", "", true)).toMatch(/model/);
  });
});

describe("history in plain words", () => {
  const ch = (o: Partial<Change>): Change => ({ id: 1, at: "2026-01-01T00:00:00Z", actor_email: "a@b.c", entity: "route", row_id: "r1", label: "gpt-x on openai", action: "update", before: null, after: null, note: null, ...o });
  it("lists the fields that really changed and ignores bookkeeping columns", () => {
    const c = ch({
      before: { id: "r1", input_price: 1, output_price: 2, enabled: true, verified_at: "2026-01-01", updated_at: "t1", price_updated_by: "u" },
      after: { id: "r1", input_price: 4, output_price: 2, enabled: true, verified_at: null, updated_at: "t2", price_updated_by: "v" },
    });
    expect(changedFields(c)).toEqual([{ field: "Input price", from: "$1", to: "$4" }, { field: "Price checked", from: "Yes", to: "No" }]);
  });
  it("shows switches, lists, objects and empties readably", () => {
    expect(showValue("enabled", true)).toBe("On");
    expect(showValue("enabled", false)).toBe("Off");
    expect(showValue("cached_input_price", null)).toBe("—");
    expect(showValue("input_modalities", ["text", "image"])).toBe("text, image");
    expect(showValue("capabilities", { chat: true, vision: false, tools: true })).toBe("chat, tools");
    expect(showValue("capabilities", { chat: false })).toBe("none");
    expect(showValue("context_length", 128000)).toBe("128,000");
    expect(showValue("display_name", "")).toBe("—");
    const c = ch({ entity: "model", before: { capabilities: { chat: true } }, after: { capabilities: { chat: true, tools: true } } });
    expect(changedFields(c)).toEqual([{ field: "Capabilities", from: "chat", to: "chat, tools" }]);
  });
  it("describes actions and provider orders", () => {
    expect(actionWord("insert")).toBe("Created");
    expect(actionWord("disable")).toBe("Switched off");
    expect(actionWord("reorder")).toBe("Provider order changed");
    expect(orderText({ order: [{ id: "1", provider: "azure-openai" }, { id: "2", provider: "openai" }] })).toBe("azure-openai → openai");
    expect(orderText(null)).toBe("—");
  });
  it("allows undo only while the item is still in the state that entry left it in", () => {
    const row = (price: number, extra: Record<string, unknown> = {}) => ({ id: "r1", input_price: price, enabled: true, updated_at: `t${price}`, ...extra });
    const a = ch({ id: 5, before: row(1), after: row(2) });              // price 1 -> 2
    const b = ch({ id: 9, before: row(2), after: row(3) });              // price 2 -> 3
    const other = ch({ id: 12, row_id: "r2", after: row(99) });
    expect(canUndo([b, a], b)).toBe(true);                                // the newest entry is always the current state
    expect(canUndo([b, a], a)).toBe(false);                               // a newer change moved the row on: undo that one first
    expect(isCurrentState([other, b, a], a)).toBe(false);                 // other items do not matter
    const c = ch({ id: 15, before: row(3), after: row(2), note: "undo of change #9" }); // b was undone: the row is back to what a left
    expect(canUndo([c, b, a], a)).toBe(true);
    expect(canUndo([c, b, a], b)).toBe(false);
    expect(canUndo([c, b, a], c)).toBe(true);
    expect(canUndo([ch({ id: 1, row_id: "x" })], ch({ id: 1, row_id: "x" }))).toBe(true);
    expect(canUndo([ch({ id: 2, action: "delete" })], ch({ id: 2, action: "delete" }))).toBe(false);
  });
  it("compares provider orders for reorder entries and ignores bookkeeping columns", () => {
    const re = (id: number, order: string[]) => ch({ id, entity: "model", row_id: "m1", action: "reorder", after: { order: order.map((p) => ({ id: p, provider: p })) } });
    expect(canUndo([re(8, ["b", "a"]), re(3, ["a", "b"])], re(3, ["a", "b"]))).toBe(false);
    expect(canUndo([re(9, ["a", "b"]), re(8, ["b", "a"]), re(3, ["a", "b"])], re(3, ["a", "b"]))).toBe(true);
    const x = ch({ id: 1, after: { id: "r", input_price: 1, updated_at: "A" } });
    const y = ch({ id: 2, after: { id: "r", input_price: 1, updated_at: "B" } });
    expect(canUndo([y, x], x)).toBe(true);                                // only a bookkeeping column differs
  });
});


describe("price sheet", () => {
  const r = route({ id: "a", input_price: 1, output_price: 4, cached_input_price: null, verified_at: null });
  const checked = route({ id: "b", input_price: 2, output_price: 10, cached_input_price: 0.2, verified_at: "2026-11-25T10:00:00Z" });

  it("starts from the stored values and treats an unchanged row as no change", () => {
    expect(priceEditOf(r)).toEqual({ input: "1", output: "4", cached: "", verified: false });
    expect(priceEditOf(checked)).toEqual({ input: "2", output: "10", cached: "0.2", verified: true });
    expect(pricePatch(r, priceEditOf(r))).toBeNull();
    expect(pricePatch(r, { ...priceEditOf(r), input: "1.0" })).toBeNull(); // typed back to the same number
  });

  it("sends only what changed, and always says whether the price counts as checked", () => {
    expect(pricePatch(r, { input: "2", output: "10", cached: "0.2", verified: true })).toEqual({ input_price: 2, output_price: 10, cached_input_price: 0.2, verified: true });
    expect(pricePatch(r, { ...priceEditOf(r), output: "5" })).toEqual({ output_price: 5, verified: false }); // a changed price is not checked unless the operator ticks it
    expect(pricePatch(checked, { ...priceEditOf(checked), output: "11" })).toEqual({ output_price: 11, verified: true }); // the operator kept it ticked
    expect(pricePatch(checked, { ...priceEditOf(checked), verified: false })).toEqual({ verified: false }); // only the tick changed
    expect(pricePatch(r, { ...priceEditOf(r), verified: true })).toEqual({ verified: true });
  });

  it("clears the cache read price when the cell is emptied, and sets it when filled", () => {
    expect(pricePatch(checked, { ...priceEditOf(checked), cached: "" })).toEqual({ cached_input_price: null, verified: true });
    expect(pricePatch(r, { ...priceEditOf(r), cached: "0.5" })).toEqual({ cached_input_price: 0.5, verified: false });
    expect(pricePatch(r, { ...priceEditOf(r), cached: "0" })).toEqual({ cached_input_price: 0, verified: false }); // free is not the same as none
  });

  it("lists only rows that really changed", () => {
    const edits = new Map([["a", { input: "2", output: "4", cached: "", verified: false }], ["b", priceEditOf(checked)]]);
    const rows = changedPriceRows([r, checked], edits);
    expect(rows.map((x) => x.route.id)).toEqual(["a"]);
    expect(rows[0].patch).toEqual({ input_price: 2, verified: false });
  });

  it("explains a bad price in plain words and allows an empty cache price", () => {
    expect(priceEditProblem({ input: "1", output: "2", cached: "", verified: false })).toBeNull();
    for (const bad of [{ input: "", output: "2", cached: "" }, { input: "-1", output: "2", cached: "" }, { input: "1", output: "abc", cached: "" }, { input: "1", output: "2", cached: "10001" }]) {
      expect(priceEditProblem({ ...bad, verified: false })).toMatch(/between 0 and 10,000/);
    }
  });

  it("checks a patch that reaches the server: known keys only, numbers in range", () => {
    expect(validatePricePatch({ input_price: 2, verified: true })).toBeNull();
    expect(validatePricePatch({ cached_input_price: null })).toBeNull();
    for (const bad of [null, [], {}, { region: "us" }, { input_price: -1 }, { output_price: 10001 }, { input_price: "2" }, { cached_input_price: "x" }, { verified: "yes" }, { input_price: NaN }]) {
      expect(validatePricePatch(bad)).not.toBeNull();
    }
  });

  it("shows what a customer pays: the provider price plus the markup, at least two decimals", () => {
    expect(customerPriceText(2, 5)).toBe("2.10");
    expect(customerPriceText(10, 5)).toBe("10.50");
    expect(customerPriceText(0.006, 5)).toBe("0.0063");
    expect(customerPriceText(4, 0)).toBe("4.00");
    expect(customerPriceText(0, 5)).toBe("0.00");
    expect(customerPriceText(1, 500)).toBe("6.00");
    expect(customerPriceText(NaN, 5)).toBe("—");
    expect(customerPriceText(1, NaN)).toBe("—");
  });

  it("edits token-priced offers only, and can find offers that still have no price", () => {
    expect(isTokenRoute(r)).toBe(true);
    expect(isTokenRoute(route({ price_unit: "token" }))).toBe(true);
    expect(isTokenRoute(route({ price_unit: "image", unit_price: 0.04 }))).toBe(false);
    const free = route({ id: "z", input_price: 0, output_price: 0 });
    expect(filterOffers([r, free, checked], { q: "", provider: "", state: "noprice" }).map((x) => x.id)).toEqual(["z"]);
  });
});

describe("self-hosted providers (F11)", () => {
  const base = { ...emptyProviderForm(), displayName: "GPU 1" };
  it("a self-hosted id starts with selfhost- and has a name", () => {
    expect(validateProviderForm({ ...base, type: "selfhost", id: "selfhost-gpu1" }, true)).toBeNull();
    for (const id of ["gpu1", "selfhost-", "selfhost-Gpu", "selfhost-" + "x".repeat(32)]) expect(validateProviderForm({ ...base, type: "selfhost", id }, true), id).toMatch(/selfhost-/);
  });
  it("an Azure resource cannot take a selfhost- id", () => {
    expect(validateProviderForm({ ...base, type: "azure", id: "selfhost-x" }, true)).toMatch(/self-hosted servers/);
    expect(validateProviderForm({ ...base, type: "azure", id: "azure-eastus2" }, true)).toBeNull();
  });
  it("the adapter is sent on creation only, from the chosen type", () => {
    expect(providerPatch({ ...base, id: "selfhost-gpu1", type: "selfhost" }, true).adapter).toBe("selfhost");
    expect(providerPatch({ ...base, id: "azure-x", type: "azure" }, true).adapter).toBe("azure");
    expect(providerPatch({ ...base, id: "selfhost-gpu1", type: "selfhost" }, false)).not.toHaveProperty("adapter");
  });
  it("names the environment variables the gateway reads", () => {
    expect(envNames("selfhost-gpu1")).toEqual({ key: "SELFHOST_GPU1_API_KEY", url: "SELFHOST_GPU1_BASE_URL" });
    expect(envNames(" azure-eastus2 ")).toEqual({ key: "AZURE_EASTUS2_API_KEY", url: "AZURE_EASTUS2_BASE_URL" });
  });
});
