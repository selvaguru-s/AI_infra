// "Start here" (I3): the four things people come to Intelligence for, each as a short checklist built from the SAME facts as the "what is missing"
// cards (readiness.ts). Pure and client-safe. A step whose fact could not be read is shown as "could not check" and is never counted as done.
import { MIN_REQUESTS, MIN_SAMPLES } from "@/lib/advisor-math";
import type { Facts, Fix } from "@/lib/readiness";

export type GoalId = "spend-less" | "check-quality" | "try-model" | "prompts";
/** A step that can be done from the Start here page itself, after a confirmation that says what it will do. */
export type GoalAction = "store-bodies" | "starter-monitor";
export type GoalStep = { id: string; done: boolean; unknown: boolean; text: string; progress?: string; link?: Fix; action?: GoalAction };
export type Goal = { id: GoalId; title: string; summary: string; steps: GoalStep[]; doneCount: number; total: number; allDone: boolean };

/** The facts the goals read: all of them. */
export const GOAL_FACTS: (keyof Facts)[] = ["storeBodies", "requests30d", "runningMonitors", "maxTenantSamples", "datasetsWithItems", "feedbackCount", "evalRunsDone", "trialsStarted", "promptsCount", "promptRequests30d"];

const n = (v: number) => v.toLocaleString("en-US");
const plural = (v: number, one: string, many: string) => `${n(v)} ${v === 1 ? one : many}`;

type Spec = { id: string; text: string; fact: keyof Facts; done: (v: number | boolean) => boolean; progress?: (v: number) => string; link?: Fix; action?: GoalAction };
const count = (v: number | boolean) => (typeof v === "number" ? v : v ? 1 : 0);

function build(facts: Facts, specs: Spec[]): GoalStep[] {
  return specs.map((s) => {
    const v = facts[s.fact];
    const unknown = v === null;
    const done = !unknown && s.done(v as number | boolean);
    return { id: s.id, done, unknown, text: s.text, progress: !unknown && typeof v === "number" && s.progress ? s.progress(v) : undefined, link: done ? undefined : s.link, action: done ? undefined : s.action };
  });
}
const goal = (id: GoalId, title: string, summary: string, steps: GoalStep[]): Goal => {
  const doneCount = steps.filter((s) => s.done).length;
  return { id, title, summary, steps, doneCount, total: steps.length, allDone: doneCount === steps.length };
};

export function goals(f: Facts): Goal[] {
  const traffic: Spec = { id: "traffic", text: "Send some requests through the gateway.", fact: "requests30d", done: (v) => count(v) >= 1, progress: (v) => `${n(v)} in the last 30 days`, link: { href: "/playground", label: "Send one in the Playground" } };
  const trial: Spec = { id: "trial", text: "Try a cheaper model on a small share (10%) of your requests before you switch everything.", fact: "trialsStarted", done: (v) => count(v) >= 1, progress: (v) => plural(v, "trial started", "trials started"), link: { href: "/advisor", label: "Open Recommendations" } };
  return [
    goal("spend-less", "Spend less", "Find cheaper models that are good enough for your work, and try them on a few requests first.", build(f, [
      traffic,
      { id: "recommendations", text: `Have enough data for a recommendation: ${MIN_REQUESTS} requests and ${MIN_SAMPLES} scored answers for one kind of work.`, fact: "maxTenantSamples", done: (v) => count(v) >= MIN_SAMPLES && (f.requests30d ?? 0) >= MIN_REQUESTS, progress: (v) => `${n(v)} scored answers so far`, link: { href: "/advisor", label: "See what is missing on Recommendations" } },
      trial,
    ])),
    goal("check-quality", "Check quality", "Know whether answers stay good over time, per model, without reading them yourself.", build(f, [
      { id: "bodies", text: "Save the text of prompts and answers, so a judge can read them. You choose how long they are kept in Settings.", fact: "storeBodies", done: (v) => v === true, action: "store-bodies", link: { href: "/settings", label: "Open Settings" } },
      traffic,
      { id: "monitor", text: "Switch on a quality monitor: a judge model scores a small share of your real answers.", fact: "runningMonitors", done: (v) => count(v) >= 1, progress: (v) => `${n(v)} running`, action: "starter-monitor", link: { href: "/quality", label: "Open Quality" } },
      { id: "feedback", text: "Let your users rate answers with a thumbs up or down. It adds scores at no cost.", fact: "feedbackCount", done: (v) => count(v) >= 1, progress: (v) => plural(v, "rating", "ratings"), link: { href: "/quality", label: "Get the code on Quality" } },
    ])),
    goal("try-model", "Try a new model safely", "Test a different model on your own examples, then give it a small share of real traffic.", build(f, [
      { id: "dataset", text: "Make a dataset: real questions and the answers you want, built from your requests or from a file.", fact: "datasetsWithItems", done: (v) => count(v) >= 1, progress: (v) => plural(v, "dataset", "datasets"), link: { href: "/datasets", label: "Open Datasets" } },
      { id: "evaluation", text: "Compare models on that dataset with an evaluation. A judge scores every answer.", fact: "evalRunsDone", done: (v) => count(v) >= 1, progress: (v) => plural(v, "finished evaluation", "finished evaluations"), link: { href: "/evals", label: "Open Evaluations" } },
      { ...trial, text: "Give the winner a small share (10%) of real requests before you switch everything." },
    ])),
    goal("prompts", "Keep prompts out of my code", "Store your instructions in the dashboard, change them without a deploy, and roll back with one click.", build(f, [
      { id: "prompt", text: "Create a prompt: the instructions your app sends, with {{variables}} for the parts that change.", fact: "promptsCount", done: (v) => count(v) >= 1, progress: (v) => plural(v, "prompt", "prompts"), link: { href: "/prompts", label: "Open Prompts" } },
      { id: "used", text: "Send a request that uses it. The prompt page shows the exact code to copy.", fact: "promptRequests30d", done: (v) => count(v) >= 1, progress: (v) => `${n(v)} in the last 30 days`, link: { href: "/prompts", label: "Open your prompt for the code" } },
    ])),
  ];
}

/** The one number shown on a goal card: "2 of 4 done". */
export const progressText = (g: Goal) => `${g.doneCount} of ${g.total} done`;
