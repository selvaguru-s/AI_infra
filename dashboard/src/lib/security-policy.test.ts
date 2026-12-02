import { describe, expect, it } from "vitest";
import { buildPolicy, regionChoices, routingSummary, setNoTraining, toggleRegion, whyRoutingDiffers, EMPTY_POLICY, ENFORCED, GUARDRAIL_TEXT, onModes, parsePolicy, samePolicy, setField, setMode, summary, whyDifferent, type Policy } from "./security-policy";

const p = (raw: unknown) => parsePolicy(raw);

describe("parsePolicy", () => {
  it("reads what the database stores", () => {
    const x = p({ v: 1, guardrails: { pii: { mode: "mask", fail: "closed", stage: "in", threshold: 0.7 }, harm: { mode: "flag" } }, streaming: { hold_back: true } });
    expect(x.guardrails.pii).toEqual({ mode: "mask", fail: "closed", stage: "in", threshold: 0.7 });
    expect(x.guardrails.harm).toEqual({ mode: "flag" });
    expect(x.holdBack).toBe(true);
  });
  it("drops anything odd instead of showing it wrongly", () => {
    for (const raw of [null, undefined, 5, "x", [], {}, { guardrails: [] }, { guardrails: { a: 1, b: { mode: "shout" }, c: [] } }]) {
      expect(p(raw)).toEqual(EMPTY_POLICY);
    }
    expect(p({ guardrails: { pii: { mode: "flag", fail: "x", stage: "y", threshold: 5 } } }).guardrails.pii).toEqual({ mode: "flag" });
    expect(p({ streaming: { hold_back: "yes" } }).holdBack).toBe(false);
  });
});

describe("buildPolicy", () => {
  it("leaves out guardrails that are off and anything not set", () => {
    const body = buildPolicy({ guardrails: { pii: { mode: "off", stage: "in" }, harm: { mode: "block" }, secrets: { mode: "mask", fail: "closed", threshold: 0.5 } }, holdBack: false });
    expect(body).toEqual({ v: 1, guardrails: { harm: { mode: "block" }, secrets: { mode: "mask", fail: "closed", threshold: 0.5 } } });
  });
  it("an empty policy is just the version, and hold_back appears only when on", () => {
    expect(buildPolicy(EMPTY_POLICY)).toEqual({ v: 1 });
    expect(buildPolicy({ guardrails: {}, holdBack: true })).toEqual({ v: 1, streaming: { hold_back: true } });
  });
  it("round-trips: parse(build(x)) is x for a policy without off entries", () => {
    const x: Policy = { guardrails: { injection: { mode: "block", fail: "closed", stage: "in" }, pii: { mode: "flag" } }, holdBack: true };
    expect(parsePolicy(buildPolicy(x))).toEqual(x);
  });
});

describe("editing", () => {
  it("switching on starts from what is there and keeps the person's other choices", () => {
    let x = setField(EMPTY_POLICY, "pii", "fail", "closed");
    expect(x.guardrails.pii).toEqual({ mode: "off", fail: "closed" });
    x = setMode(x, "pii", "flag");
    expect(x.guardrails.pii).toEqual({ mode: "flag", fail: "closed" });
    x = setMode(x, "pii", "off");
    expect(buildPolicy(x)).toEqual({ v: 1 }); // off is never sent, even with leftovers
  });
  it("samePolicy ignores off entries and key order", () => {
    expect(samePolicy({ guardrails: { a: { mode: "off" } }, holdBack: false }, EMPTY_POLICY)).toBe(true);
    expect(samePolicy({ guardrails: { pii: { mode: "flag" } }, holdBack: false }, EMPTY_POLICY)).toBe(false);
    expect(samePolicy({ guardrails: { pii: { mode: "flag" } }, holdBack: false }, { guardrails: { pii: { mode: "block" } }, holdBack: false })).toBe(false);
  });
});

describe("onModes", () => {
  it("is the database list without off", () => {
    expect(onModes({ id: "pii", modes: ["off", "flag", "mask", "block"], stages: ["in"], default_stage: "in" })).toEqual(["flag", "mask", "block"]);
    expect(onModes({ id: "harm", modes: ["off", "flag", "block"], stages: ["in"], default_stage: "in" })).toEqual(["flag", "block"]);
  });
  it("falls back to a sane list when the catalog is missing or odd", () => {
    expect(onModes(undefined)).toEqual(["flag", "block"]);
    expect(onModes({ id: "x", modes: ["off", "shout"], stages: [], default_stage: "in" })).toEqual(["flag"]);
  });
});

describe("whyDifferent: what the project card says when the effective setting is not what the project set", () => {
  const eff = (o: unknown) => p(o);
  it("is null when nothing differs", () => {
    expect(whyDifferent("pii", p({ guardrails: { pii: { mode: "flag" } } }), eff({ guardrails: { pii: { mode: "flag" } } }))).toBeNull();
    expect(whyDifferent("pii", EMPTY_POLICY, EMPTY_POLICY)).toBeNull();
  });
  it("says the organization switched it on", () => {
    expect(whyDifferent("pii", EMPTY_POLICY, eff({ guardrails: { pii: { mode: "block" } } }))).toBe("Switched on by your organization: refuse the request.");
  });
  it("says the organization raised it", () => {
    expect(whyDifferent("pii", p({ guardrails: { pii: { mode: "flag" } } }), eff({ guardrails: { pii: { mode: "block" } } }))).toBe("Raised to “refuse the request” because your organization requires at least that.");
  });
  it("mentions fail-closed and a wider stage when only those came from the organization", () => {
    const own = p({ guardrails: { pii: { mode: "block", stage: "in" } } });
    expect(whyDifferent("pii", own, eff({ guardrails: { pii: { mode: "block", fail: "closed", stage: "in" } } }))).toBe("If the check cannot run, requests are refused, because your organization requires it.");
    expect(whyDifferent("pii", own, eff({ guardrails: { pii: { mode: "block", fail: "open", stage: "both" } } }))).toBe("Also checks prompts and answers, because your organization does.");
  });
  it("a project that is stricter than the organization is not 'different'", () => {
    expect(whyDifferent("pii", p({ guardrails: { pii: { mode: "block" } } }), eff({ guardrails: { pii: { mode: "block" } } }))).toBeNull();
  });
});

describe("summary", () => {
  it("counts what is on", () => {
    expect(summary(EMPTY_POLICY)).toBe("No guardrail is on.");
    expect(summary(p({ guardrails: { a: { mode: "flag" } } }))).toBe("1 guardrail on (watch only 1).");
    expect(summary(p({ guardrails: { a: { mode: "flag" }, b: { mode: "flag" }, c: { mode: "block" } } }))).toBe("3 guardrails on (watch only 2, refuse the request 1).");
  });
});

describe("the guardrails this page knows", () => {
  it("each has a name and a sentence, and the ids match the database list", () => {
    expect(Object.keys(GUARDRAIL_TEXT).sort()).toEqual(["exfiltration", "harm", "injection", "pii", "prompt_leak", "secrets", "tool_abuse"]);
    for (const g of Object.values(GUARDRAIL_TEXT)) { expect(g.name.length).toBeGreaterThan(3); expect(g.what.endsWith(".")).toBe(true); }
  });
  it("only the guardrails whose check exists are marked as running", () => {
    expect([...ENFORCED].sort()).toEqual(["exfiltration", "harm", "injection", "pii", "prompt_leak", "secrets", "tool_abuse"]); // G4, G7, G10, G11. Add an id here only in the change that makes its check run.
    for (const id of ENFORCED) expect(GUARDRAIL_TEXT[id]).toBeDefined();
  });
  it("the guardrails that run say what they can miss", () => {
    for (const id of ENFORCED) expect(GUARDRAIL_TEXT[id].note?.length).toBeGreaterThan(80);
    expect(GUARDRAIL_TEXT.secrets.note).toMatch(/patterns and checksums/);
    expect(GUARDRAIL_TEXT.pii.note).toMatch(/\[NAME_1\]/);
    expect(GUARDRAIL_TEXT.pii.what).toMatch(/street addresses/);
    expect(GUARDRAIL_TEXT.harm.note).toMatch(/Keyword rules/);
    expect(GUARDRAIL_TEXT.harm.note).toMatch(/context/);
    expect(GUARDRAIL_TEXT.injection.note).toMatch(/wait for the check/);
    expect(GUARDRAIL_TEXT.injection.note).toMatch(/cannot run/);
  });
});

describe("routing policy (G14)", () => {
  it("reads and writes routing, leaving out anything not set", () => {
    const x = parsePolicy({ routing: { no_training: true, regions: ["eu", 5, "us"] } });
    expect(x.routing).toEqual({ noTraining: true, regions: ["eu", "us"] });
    expect(buildPolicy(x)).toEqual({ v: 1, routing: { no_training: true, regions: ["eu", "us"] } });
    expect(parsePolicy({ routing: {} }).routing).toBeUndefined();
    expect(parsePolicy({ routing: "eu" }).routing).toBeUndefined();
    expect(parsePolicy({ routing: { no_training: false } }).routing).toBeUndefined();
    expect(buildPolicy({ guardrails: {}, holdBack: false, routing: { noTraining: false, regions: null } })).toEqual({ v: 1 });
    expect(buildPolicy({ guardrails: {}, holdBack: false, routing: { noTraining: false, regions: [] } })).toEqual({ v: 1 });
    expect(parsePolicy({ routing: { regions: [] } }).routing).toEqual({ noTraining: false, regions: [] }); // the effective "nothing allowed"
  });
  it("toggles regions and falls back to any region when the last one is unchecked", () => {
    let p = toggleRegion(EMPTY_POLICY, "eu", true);
    p = toggleRegion(p, "us", true);
    expect(p.routing).toEqual({ noTraining: false, regions: ["eu", "us"] });
    p = toggleRegion(toggleRegion(p, "eu", false), "us", false);
    expect(p.routing).toEqual({ noTraining: false, regions: null });
    expect(setNoTraining(p, true).routing).toEqual({ noTraining: true, regions: null });
    expect(samePolicy(EMPTY_POLICY, setNoTraining(EMPTY_POLICY, false))).toBe(true);
    expect(samePolicy(EMPTY_POLICY, setNoTraining(EMPTY_POLICY, true))).toBe(false);
  });
  it("lists the known regions with global first, plus any already chosen", () => {
    expect(regionChoices(["us", "global", "eu"], ["ap"])).toEqual(["global", "ap", "eu", "us"]);
    expect(regionChoices([], null)).toEqual([]);
  });
  it("says why a project's effective routing differs", () => {
    const own = parsePolicy({ routing: { regions: ["eu", "us"] } });
    expect(whyRoutingDiffers(own, parsePolicy({ routing: { regions: ["eu", "us"] } }))).toBeNull();
    expect(whyRoutingDiffers(own, parsePolicy({ routing: { no_training: true, regions: ["eu"] } }))).toMatch(/never used.*only these regions are used: eu/);
    expect(whyRoutingDiffers(own, parsePolicy({ routing: { regions: [] } }))).toMatch(/no region is allowed/);
    expect(whyRoutingDiffers(EMPTY_POLICY, parsePolicy({}))).toBeNull();
  });
  it("summarises", () => {
    expect(routingSummary(EMPTY_POLICY)).toBe("");
    expect(routingSummary(parsePolicy({ routing: { no_training: true, regions: ["eu"] } }))).toBe("never a provider that may train on your data; only regions eu");
  });
});

describe("tool allow and deny lists (M4)", () => {
  const tp = (x: Partial<Policy["guardrails"][string]>): Policy => ({ guardrails: { tool_abuse: { mode: "block", ...x } }, holdBack: false });
  it("round-trips the lists on tool_abuse only", async () => {
    const m = await import("./security-policy");
    const raw = { v: 1, guardrails: { tool_abuse: { mode: "block", allow: ["a", "b"], deny: ["c"] }, pii: { mode: "flag", allow: ["x"] } } };
    const p = m.parsePolicy(raw);
    expect(p.guardrails.tool_abuse.allow).toEqual(["a", "b"]);
    expect(p.guardrails.tool_abuse.deny).toEqual(["c"]);
    expect(p.guardrails.pii.allow).toBeUndefined();
    expect(m.buildPolicy(p)).toEqual({ v: 1, guardrails: { tool_abuse: { mode: "block", allow: ["a", "b"], deny: ["c"] }, pii: { mode: "flag" } } });
  });
  it("splits what a person types on lines, commas and spaces, without repeats", async () => {
    const m = await import("./security-policy");
    expect(m.parseToolNames("send_email\n delete_account, send_email;search")).toEqual(["send_email", "delete_account", "search"]);
    expect(m.parseToolNames("  \n ")).toEqual([]);
    expect(m.toolNamesText(["a", "b"])).toBe("a\nb");
  });
  it("says what cannot be saved, the way the database does", async () => {
    const m = await import("./security-policy");
    expect(m.toolListProblem(tp({ deny: ["ok_name"] }))).toBeNull();
    expect(m.toolListProblem(tp({ deny: ["bad/name"] }))).toMatch(/not a tool name/);
    expect(m.toolListProblem(tp({ allow: Array.from({ length: 41 }, (_, i) => "t" + i) }))).toMatch(/40 names/);
    expect(m.toolListProblem({ guardrails: { tool_abuse: { mode: "off", deny: ["bad/name"] } }, holdBack: false })).toBeNull();
  });
  it("setToolList adds and clears one list and keeps the rest", async () => {
    const m = await import("./security-policy");
    const p = m.setToolList(tp({ deny: ["a"] }), "allow", ["b"]);
    expect(p.guardrails.tool_abuse).toEqual({ mode: "block", deny: ["a"], allow: ["b"] });
    expect(m.setToolList(p, "deny", []).guardrails.tool_abuse).toEqual({ mode: "block", allow: ["b"] });
  });
  it("explains what the organization's lists add", async () => {
    const m = await import("./security-policy");
    expect(m.whyToolListsDiffer(tp({ deny: ["a"] }), tp({ deny: ["a"] }))).toBeNull();
    expect(m.whyToolListsDiffer(tp({ deny: ["a"] }), tp({ deny: ["a", "pay"] }))).toMatch(/also refused: pay/);
    expect(m.whyToolListsDiffer(tp({ allow: ["a", "z"] }), tp({ allow: ["a"] }))).toMatch(/only these tools are allowed: a/);
  });
});
