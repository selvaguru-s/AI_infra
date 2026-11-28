import { describe, expect, it } from "vitest";
import { MIN_REQUESTS, MIN_SAMPLES } from "@/lib/advisor-math";
import { openSteps, PAGE_FACTS, readiness, type Facts, type PageKey } from "./readiness";

const goalNone = { feedbackCount: null, evalRunsDone: null, trialsStarted: null, promptsCount: null, promptRequests30d: null };
const none: Facts = { storeBodies: null, requests30d: null, autoRequests30d: null, keys: null, datasetsWithItems: null, runningMonitors: null, maxTenantSamples: null, ...goalNone };
const empty: Facts = { storeBodies: false, requests30d: 0, autoRequests30d: 0, keys: 0, datasetsWithItems: 0, runningMonitors: 0, maxTenantSamples: 0, feedbackCount: 0, evalRunsDone: 0, trialsStarted: 0, promptsCount: 0, promptRequests30d: 0 };
const full: Facts = { storeBodies: true, requests30d: 500, autoRequests30d: 40, keys: 2, datasetsWithItems: 3, runningMonitors: 1, maxTenantSamples: 80, feedbackCount: 5, evalRunsDone: 2, trialsStarted: 1, promptsCount: 2, promptRequests30d: 30 };
const pages = Object.keys(PAGE_FACTS) as PageKey[];

describe("a fresh project", () => {
  it("every page has something missing, each step in words with a way to fix it", () => {
    for (const p of pages) {
      const open = openSteps(readiness(p, empty));
      expect(open.length, p).toBeGreaterThan(0);
      for (const s of open) { expect(s.text.length, `${p}/${s.id}`).toBeGreaterThan(20); expect(s.fix ?? s.hint, `${p}/${s.id}`).toBeTruthy(); }
    }
  });
  it("the numbers are shown as 'N so far'", () => {
    expect(readiness("advisor", { ...empty, requests30d: 12 }).find((s) => s.id === "traffic")?.progress).toBe("12 so far");
    expect(readiness("savings", { ...empty, requests30d: 1234 })[0].done).toBe(true);
  });
});

describe("a fully set-up project", () => {
  it("shows no open step on any page", () => { for (const p of pages) expect(openSteps(readiness(p, full)), p).toEqual([]); });
});

describe("unknown facts are never guessed", () => {
  it("a fact that could not be read gives no step at all", () => { for (const p of pages) expect(readiness(p, none), p).toEqual([]); });
  it("only the unknown step disappears", () => {
    const steps = readiness("quality", { ...empty, requests30d: null });
    expect(steps.map((s) => s.id)).toEqual(["bodies", "monitor"]);
  });
});

describe("the advisor numbers are the advisor's own", () => {
  it("uses MIN_REQUESTS and MIN_SAMPLES", () => {
    const at = (r: number, s: number) => openSteps(readiness("advisor", { ...full, requests30d: r, maxTenantSamples: s })).map((x) => x.id);
    expect(at(MIN_REQUESTS - 1, MIN_SAMPLES)).toEqual(["traffic"]);
    expect(at(MIN_REQUESTS, MIN_SAMPLES - 1)).toEqual(["scores"]);
    expect(at(MIN_REQUESTS, MIN_SAMPLES)).toEqual([]);
    expect(readiness("advisor", empty).find((s) => s.id === "scores")?.text).toContain(`${MIN_SAMPLES} scored answers`);
  });
});

describe("page rules", () => {
  it("datasets: the bodies step says an upload does not need it, and the fix is in Settings", () => {
    const s = readiness("datasets", empty).find((x) => x.id === "bodies")!;
    expect(s.text).toContain("Uploading a file does not");
    expect(s.fix?.href).toBe("/settings");
    expect(readiness("datasets", { ...empty, storeBodies: true }).find((x) => x.id === "bodies")?.done).toBe(true);
  });
  it("agents: a key is the only need, and one key is enough (singular wording)", () => {
    expect(readiness("agents", { ...empty, keys: 1 })[0]).toMatchObject({ done: true, progress: "1 key" });
    expect(readiness("agents", empty)[0].fix?.href).toBe("/keys");
  });
  it("evals and routing", () => {
    expect(readiness("evals", empty)[0].fix?.href).toBe("/datasets");
    expect(readiness("routing", empty)[0].text).toContain("model “auto”");
  });
  it("every fact each page needs is declared in PAGE_FACTS (so the loader reads no more than needed)", () => {
    const all: Record<PageKey, string[]> = { agents: ["key"], datasets: ["bodies", "traffic"], evals: ["dataset"], quality: ["bodies", "traffic", "monitor"], routing: ["auto"], savings: ["traffic"], advisor: ["traffic", "scores"] };
    for (const p of pages) expect(readiness(p, empty).map((s) => s.id), p).toEqual(all[p]);
  });
});
