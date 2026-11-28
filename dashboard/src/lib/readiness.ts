// "What is missing" (I2): for each Intelligence page, the plain list of what it needs before it has something to show, and how far along you are.
// Pure and client-safe. A fact that could not be read (null) never produces a step: we do not guess. The numbers come from advisor-math so the page
// and the card can never disagree.
import { MIN_REQUESTS, MIN_SAMPLES } from "@/lib/advisor-math";

export type Facts = {
  storeBodies: boolean | null;       // "Store prompt and response bodies" in Settings
  requests30d: number | null;        // answered requests of this project in the last 30 days
  autoRequests30d: number | null;    // of those, sent with model "auto" (or an automatic agent)
  keys: number | null;               // active API keys of this project (null when the role cannot see keys)
  datasetsWithItems: number | null;  // datasets of this project with at least one item
  runningMonitors: number | null;    // quality monitors that are switched on
  maxTenantSamples: number | null;   // the most scored answers any (task, model) has from this org's own results
  // used by the "Start here" goals (goals.ts)
  feedbackCount: number | null;      // thumbs up or down sent for this project's requests
  evalRunsDone: number | null;       // finished evaluation runs in this project
  trialsStarted: number | null;      // 10% trials ever started in this project
  promptsCount: number | null;       // stored prompts in this project
  promptRequests30d: number | null;  // answered requests in the last 30 days that used a stored prompt
};
export type PageKey = "agents" | "datasets" | "evals" | "quality" | "routing" | "savings" | "advisor";
export type Fix = { href: string; label: string };
export type Step = { id: string; done: boolean; text: string; progress?: string; fix?: Fix; hint?: string };   // fix = a link to go to; hint = plain words when the fix is on this page

export const PAGE_FACTS: Record<PageKey, (keyof Facts)[]> = {
  agents: ["keys"],
  datasets: ["storeBodies", "requests30d"],
  evals: ["datasetsWithItems"],
  quality: ["storeBodies", "requests30d", "runningMonitors"],
  routing: ["autoRequests30d"],
  savings: ["requests30d"],
  advisor: ["requests30d", "maxTenantSamples"],
};

const n = (v: number) => v.toLocaleString("en-US");
const SEND: Fix = { href: "/playground", label: "Send a request in the Playground" };

/** All steps for a page (done or not). Steps whose fact is unknown are left out. */
export function readiness(page: PageKey, f: Facts): Step[] {
  const out: Step[] = [];
  const add = (s: Step | null) => { if (s) out.push(s); };
  const bodies = (why: string): Step | null => f.storeBodies === null ? null
    : { id: "bodies", done: f.storeBodies, text: `Store prompt and response bodies is ${f.storeBodies ? "On" : "Off"}: ${why}`, fix: f.storeBodies ? undefined : { href: "/settings", label: "Turn it on in Settings" } };
  const traffic = (need: number, why: string): Step | null => f.requests30d === null ? null
    : { id: "traffic", done: f.requests30d >= need, text: `${need === 1 ? "At least one answered request" : `At least ${n(need)} answered requests`} in the last 30 days: ${why}`, progress: `${n(f.requests30d)} so far`, fix: f.requests30d >= need ? undefined : SEND };
  switch (page) {
    case "agents":
      add(f.keys === null ? null : { id: "key", done: f.keys >= 1, text: "An API key in this project: an agent is used through a key (or by name in your code).", progress: `${n(f.keys)} key${f.keys === 1 ? "" : "s"}`, fix: f.keys >= 1 ? undefined : { href: "/keys", label: "Create an API key" } });
      break;
    case "datasets":
      add(bodies("a dataset built from your requests needs the saved questions and answers. (Uploading a file does not.)"));
      add(traffic(1, "there is nothing to build a dataset from before that."));
      break;
    case "evals":
      add(f.datasetsWithItems === null ? null : { id: "dataset", done: f.datasetsWithItems >= 1, text: "A dataset with at least one test case: an evaluation runs a dataset through the models you pick.", progress: `${n(f.datasetsWithItems)} dataset${f.datasetsWithItems === 1 ? "" : "s"}`, fix: f.datasetsWithItems >= 1 ? undefined : { href: "/datasets", label: "Make a dataset" } });
      break;
    case "quality":
      add(bodies("a monitor reads the saved answers to judge them."));
      add(traffic(1, "a monitor judges a share of real answers."));
      add(f.runningMonitors === null ? null : { id: "monitor", done: f.runningMonitors >= 1, text: "A quality monitor that is switched on.", progress: `${n(f.runningMonitors)} running`, hint: f.runningMonitors >= 1 ? undefined : "Use the “Add monitor” button at the top of this page." });
      break;
    case "routing":
      add(f.autoRequests30d === null ? null : { id: "auto", done: f.autoRequests30d >= 1, text: "A request sent with model “auto” (or to an agent set to automatic): this page shows how those were routed.", progress: `${n(f.autoRequests30d)} so far`, hint: f.autoRequests30d >= 1 ? undefined : "Open “Use in your code” below the title for the few lines to add." });
      break;
    case "savings":
      add(traffic(1, "the savings checks read your real traffic."));
      break;
    case "advisor":
      add(traffic(MIN_REQUESTS, "a kind of work needs this many requests before it gets a recommendation."));
      add(f.maxTenantSamples === null ? null : { id: "scores", done: f.maxTenantSamples >= MIN_SAMPLES, text: `At least ${MIN_SAMPLES} scored answers of your own for one kind of work and model: a recommendation compares quality, not only price.`, progress: `${n(f.maxTenantSamples)} so far`, fix: f.maxTenantSamples >= MIN_SAMPLES ? undefined : { href: "/quality", label: "Turn on a quality monitor, or run an evaluation or send feedback" } });
      break;
  }
  return out;
}

/** The steps still open, or an empty list when the page has everything it needs (then no card is shown). */
export const openSteps = (steps: Step[]): Step[] => steps.filter((s) => !s.done);
