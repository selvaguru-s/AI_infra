import { describe, expect, it } from "vitest";
import { MIN_REQUESTS, MIN_SAMPLES } from "@/lib/advisor-math";
import { GOAL_FACTS, goals, progressText } from "./goals";
import type { Facts } from "./readiness";

const none: Facts = { storeBodies: null, requests30d: null, autoRequests30d: null, keys: null, datasetsWithItems: null, runningMonitors: null, maxTenantSamples: null, feedbackCount: null, evalRunsDone: null, trialsStarted: null, promptsCount: null, promptRequests30d: null };
const empty: Facts = { storeBodies: false, requests30d: 0, autoRequests30d: 0, keys: 0, datasetsWithItems: 0, runningMonitors: 0, maxTenantSamples: 0, feedbackCount: 0, evalRunsDone: 0, trialsStarted: 0, promptsCount: 0, promptRequests30d: 0 };
const full: Facts = { storeBodies: true, requests30d: 500, autoRequests30d: 40, keys: 2, datasetsWithItems: 3, runningMonitors: 1, maxTenantSamples: 80, feedbackCount: 5, evalRunsDone: 2, trialsStarted: 1, promptsCount: 2, promptRequests30d: 30 };
const byId = (f: Facts) => Object.fromEntries(goals(f).map((g) => [g.id, g]));

describe("the four goals", () => {
  it("are in a fixed order with plain titles", () => {
    expect(goals(empty).map((g) => g.title)).toEqual(["Spend less", "Check quality", "Try a new model safely", "Keep prompts out of my code"]);
  });
  it("a fresh project has nothing done, every open step has a link or an action, and progress reads '0 of N done'", () => {
    for (const g of goals(empty)) {
      expect(g.doneCount, g.id).toBe(0);
      expect(g.allDone).toBe(false);
      expect(progressText(g)).toBe(`0 of ${g.total} done`);
      for (const s of g.steps) expect(s.link ?? s.action, `${g.id}/${s.id}`).toBeTruthy();
    }
  });
  it("a fully set-up project has every goal done and no link or action left", () => {
    for (const g of goals(full)) { expect(g.allDone, g.id).toBe(true); for (const s of g.steps) { expect(s.link).toBeUndefined(); expect(s.action).toBeUndefined(); } }
  });
});

describe("one-click steps", () => {
  it("only two steps can be done from the page: turning bodies on and starting a monitor, both on Check quality", () => {
    const actions = goals(empty).flatMap((g) => g.steps.filter((s) => s.action).map((s) => `${g.id}/${s.id}/${s.action}`));
    expect(actions).toEqual(["check-quality/bodies/store-bodies", "check-quality/monitor/starter-monitor"]);
  });
  it("a step that is already done offers no action", () => {
    const q = byId({ ...empty, storeBodies: true, runningMonitors: 1 })["check-quality"];
    expect(q.steps.find((s) => s.id === "bodies")).toMatchObject({ done: true, action: undefined });
    expect(q.steps.find((s) => s.id === "monitor")).toMatchObject({ done: true, action: undefined });
  });
});

describe("unknown facts", () => {
  it("are marked unknown, never counted as done, and carry no progress number", () => {
    for (const g of goals(none)) { expect(g.doneCount).toBe(0); for (const s of g.steps) { expect(s.unknown).toBe(true); expect(s.done).toBe(false); expect(s.progress).toBeUndefined(); } }
  });
  it("one unreadable fact only affects its own step", () => {
    const g = byId({ ...full, requests30d: null })["check-quality"];
    expect(g.steps.find((s) => s.id === "traffic")).toMatchObject({ unknown: true, done: false });
    expect(g.steps.find((s) => s.id === "bodies")).toMatchObject({ unknown: false, done: true });
  });
});

describe("the numbers are the advisor's", () => {
  it("recommendations need MIN_REQUESTS requests and MIN_SAMPLES scored answers", () => {
    const rec = (r: number, s: number) => byId({ ...empty, requests30d: r, maxTenantSamples: s })["spend-less"].steps.find((x) => x.id === "recommendations")!.done;
    expect(rec(MIN_REQUESTS, MIN_SAMPLES)).toBe(true);
    expect(rec(MIN_REQUESTS - 1, MIN_SAMPLES)).toBe(false);
    expect(rec(MIN_REQUESTS, MIN_SAMPLES - 1)).toBe(false);
    expect(goals(empty)[0].steps[1].text).toContain(`${MIN_REQUESTS} requests and ${MIN_SAMPLES} scored answers`);
  });
  it("progress text is singular for one", () => {
    expect(byId({ ...empty, trialsStarted: 1 })["spend-less"].steps[2].progress).toBe("1 trial started");
    expect(byId({ ...empty, evalRunsDone: 2 })["try-model"].steps[1].progress).toBe("2 finished evaluations");
  });
});

describe("facts", () => {
  it("GOAL_FACTS lists every fact a goal reads", () => {
    const touched = new Set<string>();
    const proxy = new Proxy(full, { get: (t, k) => { touched.add(String(k)); return (t as Record<string, unknown>)[k as string]; } });
    goals(proxy as Facts);
    for (const k of touched) expect(GOAL_FACTS, k).toContain(k);
  });
});
