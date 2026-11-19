import { describe, expect, it } from "vitest";
import { describeDiff, headline, summarize, type ProviderCheck } from "./catalog-check";

const base = (p: Partial<ProviderCheck>): ProviderCheck => ({ provider: "openai", status: "ok", listed: 10, checked: 4, missing: [], found_as: [], extra: [], extra_total: 0, differs: [], notes: [], ...p });

describe("summarize", () => {
  it("is green only when every route was found and there is nothing to note", () => {
    expect(summarize(base({}))).toEqual({ tone: "good", label: "All routes found" });
    expect(summarize(base({ checked: 0 }))).toEqual({ tone: "good", label: "Nothing to check" });
  });
  it("is red for broken routes, with the right grammar", () => {
    expect(summarize(base({ missing: [{ model: "a", provider_model_id: "a", priority: 1 }] }))).toEqual({ tone: "bad", label: "1 route not found at the provider" });
    expect(summarize(base({ missing: [1, 2, 3].map((i) => ({ model: `m${i}`, provider_model_id: `m${i}`, priority: 1 })) })).label).toBe("3 routes not found at the provider");
  });
  it("is amber for differences or notes, and plain words for every other status", () => {
    expect(summarize(base({ notes: ["x"] })).tone).toBe("warn");
    expect(summarize(base({ differs: [{ model: "a", provider_model_id: "a", field: "context", ours: 1, theirs: 2 }] })).tone).toBe("warn");
    expect(summarize(base({ status: "no_credentials" })).label).toMatch(/no platform key/);
    expect(summarize(base({ status: "auth_failed" })).tone).toBe("bad");
    expect(summarize(base({ status: "unavailable" })).tone).toBe("warn");
    expect(summarize(base({ status: "no_lister" })).tone).toBe("neutral");
  });
});

describe("headline and describeDiff", () => {
  it("counts only providers that were really checked", () => {
    const r = { checked_at: "x", providers: [base({ missing: [{ model: "a", provider_model_id: "a", priority: 1 }] }), base({ provider: "google", status: "no_credentials" }), base({ provider: "bedrock" })] };
    expect(headline(r)).toBe("2 of 3 providers checked · 1 broken route · 1 not checked");
    expect(headline({ checked_at: "x", providers: [base({}), base({ provider: "b" })] })).toBe("2 of 2 providers checked · no broken routes");
  });
  it("describes a size difference in plain words", () => {
    expect(describeDiff({ model: "gemini-2.5-pro", provider_model_id: "gemini-2.5-pro", field: "context", ours: 1048576, theirs: 1000000 })).toBe("gemini-2.5-pro: we say context size 1,048,576, the provider says 1,000,000");
    expect(describeDiff({ model: "m", provider_model_id: "m", field: "max_output", ours: 8192, theirs: 4096 })).toContain("maximum output 8,192");
  });
});
