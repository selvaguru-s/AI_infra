import { describe, expect, it } from "vitest";
import { baseModelPatch, baseModelToForm, emptyBaseModelForm, licenseState, sizeText, validateBaseModelForm, type BaseModel } from "./base-models";

const ok = { ...emptyBaseModelForm, hfRepo: "Qwen/Qwen2.5-7B-Instruct", displayName: "Qwen 2.5 7B" };
const model: BaseModel = { id: "1", hf_repo: "a/b", display_name: "A B", family: null, params_b: "7.61", context_length: 32768, good_for: ["qa", "support"], min_examples: 100, max_examples: 20000,
  license: null, license_url: null, license_checked_at: null, train_price_usd_per_1k: "2.5", input_price_per_1m: "0.2", output_price_per_1m: 0.4, notes: null, enabled: false };

describe("validateBaseModelForm", () => {
  it("accepts a minimal model", () => expect(validateBaseModelForm(ok)).toBeNull());
  it("explains each mistake in plain words", () => {
    expect(validateBaseModelForm({ ...ok, hfRepo: "no spaces/allowed here" })).toMatch(/Hugging Face name/);
    expect(validateBaseModelForm({ ...ok, hfRepo: "justaname" })).toMatch(/Hugging Face name/);
    expect(validateBaseModelForm({ ...ok, displayName: " " })).toMatch(/display name/);
    expect(validateBaseModelForm({ ...ok, paramsB: "0" })).toMatch(/Parameters/);
    expect(validateBaseModelForm({ ...ok, paramsB: "big" })).toMatch(/Parameters/);
    expect(validateBaseModelForm({ ...ok, contextLength: "100" })).toMatch(/context length/);
    expect(validateBaseModelForm({ ...ok, contextLength: "8k" })).toMatch(/context length/);
    expect(validateBaseModelForm({ ...ok, minExamples: "0" })).toMatch(/fewest/);
    expect(validateBaseModelForm({ ...ok, minExamples: "500", maxExamples: "100" })).toMatch(/most examples/);
    expect(validateBaseModelForm({ ...ok, trainPrice: "-1" })).toMatch(/training price/);
    expect(validateBaseModelForm({ ...ok, inputPrice: "" })).toMatch(/input price/);
    expect(validateBaseModelForm({ ...ok, outputPrice: "x" })).toMatch(/output price/);
    expect(validateBaseModelForm({ ...ok, licenseUrl: "http://x.com" })).toMatch(/https/);
    expect(validateBaseModelForm({ ...ok, licenseCheckedAt: "yesterday" })).toMatch(/2026-11-26/);
    expect(validateBaseModelForm({ ...ok, notes: "x".repeat(1001) })).toMatch(/1,000/);
  });
  it("optional numbers may be empty", () => expect(validateBaseModelForm({ ...ok, paramsB: "", contextLength: "" })).toBeNull());
});

describe("baseModelPatch", () => {
  it("sends every field, empty text as null, and good_for as a trimmed list", () => {
    const p = baseModelPatch({ ...ok, family: "  ", paramsB: "7.61", goodFor: " qa, support ,, ", trainPrice: "2.5", licenseUrl: " https://x.com/l " });
    expect(p).toMatchObject({ hf_repo: "Qwen/Qwen2.5-7B-Instruct", family: null, params_b: 7.61, context_length: null, good_for: ["qa", "support"], train_price_usd_per_1k: 2.5, license_url: "https://x.com/l", notes: null });
  });
  it("round-trips a model through the form", () => {
    const f = baseModelToForm(model);
    expect(f).toMatchObject({ paramsB: "7.61", goodFor: "qa, support", trainPrice: "2.5", family: "", licenseUrl: "", outputPrice: "0.4" });
    expect(baseModelPatch(f)).toMatchObject({ params_b: 7.61, good_for: ["qa", "support"], family: null, input_price_per_1m: 0.2 });
  });
});

describe("licenseState", () => {
  it("is confirmed only when name, link and date are all there", () => {
    expect(licenseState(model)).toEqual({ confirmed: false, text: "Licence not confirmed (missing: name, link, check date)" });
    expect(licenseState({ ...model, license: "Apache-2.0" }).text).toBe("Licence not confirmed (missing: link, check date)");
    expect(licenseState({ ...model, license: "Apache-2.0", license_url: "https://x.com/l", license_checked_at: "2026-11-26" })).toEqual({ confirmed: true, text: "Apache-2.0, checked 2026-11-26" });
  });
});
describe("sizeText", () => it("writes billions", () => { expect(sizeText("7.61")).toBe("7.6B"); expect(sizeText(null)).toBe("—"); expect(sizeText(3)).toBe("3B"); }));
