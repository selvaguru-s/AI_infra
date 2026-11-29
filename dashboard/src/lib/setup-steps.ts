import { can, type Role } from "@/lib/roles";

export type Step = { id: string; title: string; help: string; done: boolean; href: string; cta: string };

export const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1); // keeps acronyms: "Create an API key" -> "create an API key"

/** The setup steps THIS role can actually do, in order. */
export function stepsFor(role: Role, p: { projects: number; keys: number; used: boolean; credit: boolean }): Step[] {
  const steps: Step[] = [];
  if (can(role, "projects.manage") || (can(role, "projects.view") && p.projects > 0)) {
    steps.push({ id: "project", title: "Create a project", help: "A project groups your API keys, limits and logs, for example one per app or environment.", done: p.projects > 0, href: "/projects", cta: "Create a project" });
  }
  if (can(role, "keys.manage")) {
    steps.push({ id: "key", title: "Create an API key", help: "Your app uses this key instead of the AI providers' own keys. It is shown once, so copy it.", done: p.keys > 0, href: "/keys", cta: "Create a key" });
    steps.push({ id: "request", title: "Send your first request", help: "Try a model in the Playground without any code, or point an OpenAI or Anthropic SDK at the gateway with your key (the API keys page has an example).", done: p.used, href: "/playground", cta: "Open the Playground" });
    if (p.used) steps.push({ id: "intelligence", title: "Make it better and cheaper", help: "Pick a goal (spend less, check quality, try a new model, keep prompts out of your code) and follow its short checklist.", done: false, href: "/intelligence", cta: "Open Start here" });
    if (p.used) steps.push({ id: "logs", title: "See it in Logs", help: "Every request shows up with its model, cost, speed and result.", done: false, href: "/logs", cta: "Open Logs" });
  }
  if (can(role, "billing.view")) {
    steps.push({ id: "credit", title: "Add credit", help: "Requests are paid from prepaid credit once your organization has it switched on.", done: p.credit, href: "/billing", cta: "Open Billing" });
  }
  return steps;
}
