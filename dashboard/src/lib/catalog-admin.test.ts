import { describe, expect, it } from "vitest";
import {
  emptyOfferForm, emptyProviderForm, filterOffers, moveId, offerCounts, offerPatch, offerToForm, offersByModel, orderLabel, providerPatch, priceText,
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
    expect(providerPatch(ok, true)).toEqual({ display_name: "Acme AI", website: null, notes: null, enabled: true, sort: 100 });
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
