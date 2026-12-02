// Phase 4 G3: the security policy as the Security page shows and edits it. The rules themselves (what is allowed, the merge of the
// organization's baseline with a project's own settings) live in the database (supabase/migrations/20261130000001_security_policies.sql);
// this file only reads and writes the same JSON, words it for people, and explains why a project's effective setting differs from
// what was typed ("the organization requires at least ..."). Pure functions: no server or browser APIs.

export const MODES = ["off", "flag", "mask", "block"] as const;
export type Mode = (typeof MODES)[number];
export type Fail = "open" | "closed";
export type Stage = "in" | "out" | "both";

/** allow and deny (M4) exist only on tool_abuse: tool names. */
export type Entry = { mode: Mode; fail?: Fail; stage?: Stage; threshold?: number; allow?: string[]; deny?: string[] };
/** G14: where requests may be sent. regions null = any region; an EMPTY list only appears in the effective policy (the baseline and the project share no region: nothing is allowed). */
export type Routing = { noTraining: boolean; regions: string[] | null };
export type Policy = { guardrails: Record<string, Entry>; holdBack: boolean; routing?: Routing };
/** One row of public.security_guardrail_catalog(): what the database allows for a guardrail. */
export type CatalogItem = { id: string; modes: string[]; stages: string[]; default_stage: string };

const TOOL_ABUSE = "tool_abuse";
export const EMPTY_POLICY: Policy = { guardrails: {}, holdBack: false };

const RANK: Record<Mode, number> = { off: 0, flag: 1, mask: 2, block: 3 };
export const modeRank = (m: Mode) => RANK[m];
const isMode = (v: unknown): v is Mode => typeof v === "string" && (MODES as readonly string[]).includes(v);

export const MODE_LABEL: Record<Mode, string> = { off: "Off", flag: "Watch only", mask: "Hide the match", block: "Refuse the request" };
export const MODE_HINT: Record<Mode, string> = {
  off: "Not checked.",
  flag: "Checked in the background and recorded. It never changes or stops a request, and adds no waiting time.",
  mask: "The match is replaced with a placeholder before the text goes on. The check runs before the request, so it adds a little waiting time.",
  block: "The request (or the answer) is refused with a clear error. The check runs before the request, so it adds a little waiting time.",
};
export const FAIL_LABEL: Record<Fail, string> = { open: "Let the request through", closed: "Refuse the request" };
export const STAGE_LABEL: Record<Stage, string> = { in: "What you send (prompts)", out: "What comes back (answers)", both: "Both" };

const RULES_NOTE = "Found by patterns and checksums, so something without a recognizable shape can be missed. Only what people send (not your own system prompt) and what the model answers is checked. A streamed answer is watched and recorded after it ends; it cannot be hidden or refused yet.";

/** Plain-words names for the guardrails. An id the database knows but this list does not is shown by its id. */
export const GUARDRAIL_TEXT: Record<string, { name: string; what: string; note?: string }> = {
  injection: {
    name: "Prompt injection", what: "Text that tries to take over the model, such as “ignore your instructions”, also when it is hidden in a document or a tool result.",
    note: "Found by a small model that reads your user's newest message, tool results and attached documents (not your system prompt). It catches most direct attempts and many hidden ones, but misses some role-play jailbreaks and some instructions worded like ordinary business text, and it can flag a question that is itself about prompt injection. “Refuse the request” makes each request wait for the check: usually 15 to 50 ms, up to about 0.4 s for long text. If the check cannot be done in time, “If the check cannot run” decides: let the request through, or refuse it.",
  },
  secrets: {
    name: "Secrets and keys", what: "API keys, tokens and passwords that end up in a prompt or an answer.",
    note: RULES_NOTE,
  },
  pii: {
    name: "Personal data", what: "Names, street addresses, email addresses, phone numbers, card, bank account (IBAN), IP address, and national ID numbers (Aadhaar and PAN in India; the US, UK, Spain, Brazil, France, Italy, Canada and Singapore).",
    note: RULES_NOTE + " Names and street addresses are found by a small model, so they need the security sidecar; it can miss a surname that stands alone and can flag a street name that is not a home. “Hide the match” replaces them with numbered placeholders such as [NAME_1], and the person who sent the text gets the originals back in the answer (not in a streamed answer), unless answers are hidden too.",
  },
  harm: {
    name: "Harmful content", what: "Insults, profanity, threats and hate speech; self-harm; sexual content; violence.",
    note: "Two layers, English only. A small model finds insults, profanity and threats well and hate speech without insulting words poorly. Keyword rules look for phrases of intent or request about self-harm, sexual content and violence (such as “I want to end my life” or “how do I build a bomb”), so they miss other wording. Neither understands context: a quote from a novel is flagged too, and strong but fair criticism sometimes is. Start with “Watch only”. It judges your user's newest message and the answer; a streamed answer is watched, never cut. “Refuse the request” makes each request wait for the check (a few milliseconds for the rules, up to about 0.1 s for the model on long text).",
  },
  tool_abuse: {
    name: "Dangerous tool calls", what: "A model asking to run shell commands, destructive database queries or to reach files it should not.",
    note: "Keyword rules read the tool calls in the answer: wiping or piping a download into a shell, reverse shells, sudo, DROP or TRUNCATE, a DELETE or UPDATE with no WHERE, SQL injection shapes, and reading password, key or .env files. They cannot tell an attack from a tool that really is meant to do this (a migration helper that drops a table is flagged too), and they miss commands that are hidden or encoded. Start with “Watch only”. A streamed answer is watched, never cut. You can also list tools to refuse by name, or the only tools you allow: that check looks at the tool's name, not at what it does.",
  },
  prompt_leak: {
    name: "System prompt leaks", what: "An answer that repeats your hidden instructions.",
    note: "Compares the answer with the system prompt of the same request and finds about twelve words copied in a row, ignoring capitals and punctuation. A paraphrase, a translation or an answer that spells the prompt out in pieces is not found, and a system prompt shorter than twenty words is not checked. A streamed answer is watched, never cut.",
  },
  exfiltration: {
    name: "Data leaving through links", what: "Answers that send data out through links or images pointing at unknown sites.",
    note: "Finds markdown and HTML images, and links that carry a query string, that point at a site that neither you (system prompt) nor your user mentioned. A site that only appears in a tool result or an attached document does not count, because that is where an attacker puts it. “Hide the match” takes the image out of the answer and the address out of the link. A plain address in the text that a person must click, and other ways of carrying data out, are not found. A streamed answer is watched, never changed.",
  },
};

/**
 * Guardrails whose check really runs in the gateway. A switch for any other guardrail is saved but does nothing yet, and the page
 * says so ("Not active yet"). Each later module (G4 to G11) adds its id here in the same change that makes the check run.
 */
export const ENFORCED: ReadonlySet<string> = new Set<string>(["secrets", "pii", "injection", "harm", "tool_abuse", "prompt_leak", "exfiltration"]); // G4: the rule checks run in the gateway; G7: the injection model; G10: harmful content; G11: agent and tool abuse (rules on the answer)
export const isEnforced = (id: string) => ENFORCED.has(id);

export const guardrailName = (id: string) => GUARDRAIL_TEXT[id]?.name ?? id;

/** Reads the JSON stored in the database (or the effective policy). Anything odd is dropped rather than shown wrongly. */
export function parsePolicy(raw: unknown): Policy {
  const out: Policy = { guardrails: {}, holdBack: false };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as { guardrails?: unknown; streaming?: unknown; routing?: unknown };
  if (r.guardrails && typeof r.guardrails === "object" && !Array.isArray(r.guardrails)) {
    for (const [id, v] of Object.entries(r.guardrails as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const e = v as Record<string, unknown>;
      if (!isMode(e.mode)) continue;
      const entry: Entry = { mode: e.mode };
      if (e.fail === "open" || e.fail === "closed") entry.fail = e.fail;
      if (e.stage === "in" || e.stage === "out" || e.stage === "both") entry.stage = e.stage;
      if (typeof e.threshold === "number" && e.threshold >= 0.01 && e.threshold <= 0.99) entry.threshold = e.threshold;
      const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      if (id === TOOL_ABUSE) {
        if (names(e.allow).length) entry.allow = names(e.allow);
        if (names(e.deny).length) entry.deny = names(e.deny);
      }
      out.guardrails[id] = entry;
    }
  }
  const s = r.streaming as { hold_back?: unknown } | undefined;
  out.holdBack = !!s && typeof s === "object" && s.hold_back === true;
  const rt = r.routing as { no_training?: unknown; regions?: unknown } | undefined;
  if (rt && typeof rt === "object" && !Array.isArray(rt)) {
    const regions = Array.isArray(rt.regions) ? rt.regions.filter((x): x is string => typeof x === "string") : null;
    if (rt.no_training === true || regions !== null) out.routing = { noTraining: rt.no_training === true, regions };
  }
  return out;
}

/** The JSON the database function takes. Guardrails that are off are left out (no entry = off), and so is anything that is not set. */
export function buildPolicy(p: Policy): Record<string, unknown> {
  const guardrails: Record<string, unknown> = {};
  for (const [id, e] of Object.entries(p.guardrails)) {
    if (e.mode === "off") continue;
    const o: Record<string, unknown> = { mode: e.mode };
    if (e.fail) o.fail = e.fail;
    if (e.stage) o.stage = e.stage;
    if (e.threshold !== undefined) o.threshold = e.threshold;
    if (id === TOOL_ABUSE) {
      if (e.allow?.length) o.allow = e.allow;
      if (e.deny?.length) o.deny = e.deny;
    }
    guardrails[id] = o;
  }
  const out: Record<string, unknown> = { v: 1 };
  if (Object.keys(guardrails).length) out.guardrails = guardrails;
  if (p.holdBack) out.streaming = { hold_back: true };
  const routing: Record<string, unknown> = {};
  if (p.routing?.noTraining) routing.no_training = true;
  if (p.routing?.regions && p.routing.regions.length > 0) routing.regions = p.routing.regions;
  if (Object.keys(routing).length) out.routing = routing;
  return out;
}

/** True when two policies say the same thing (used to enable the Save button only after a real change). */
export function samePolicy(a: Policy, b: Policy): boolean {
  return JSON.stringify(buildPolicy(a)) === JSON.stringify(buildPolicy(b));
}

/** Sets one guardrail, keeping what the person already chose for it (fail, stage, threshold). Switching ON starts at "Watch only". */
export function setMode(p: Policy, id: string, mode: Mode): Policy {
  const cur = p.guardrails[id];
  return { ...p, guardrails: { ...p.guardrails, [id]: { ...cur, mode } } };
}
export function setField<K extends "fail" | "stage">(p: Policy, id: string, key: K, value: Entry[K]): Policy {
  const cur = p.guardrails[id] ?? { mode: "off" as Mode };
  return { ...p, guardrails: { ...p.guardrails, [id]: { ...cur, [key]: value } } };
}

export const entryMode = (p: Policy, id: string): Mode => p.guardrails[id]?.mode ?? "off";

/** The modes a guardrail offers in the menu once it is on (the database list without "off", which is the switch). */
export function onModes(item: CatalogItem | undefined): Mode[] {
  const all = (item?.modes ?? ["flag", "block"]).filter((m): m is Mode => isMode(m) && m !== "off");
  return all.length ? all : ["flag"];
}

/**
 * Why a project's effective setting is not what was set on the project: the sentence under a guardrail row, or null when the project's own
 * setting is what applies. `effective` is the policy the database computed (baseline merged with the project, never weaker than the baseline).
 */
export function whyDifferent(id: string, own: Policy, effective: Policy): string | null {
  const mine = entryMode(own, id);
  const eff = effective.guardrails[id];
  if (!eff) return null;
  if (mine === "off") return `Switched on by your organization: ${MODE_LABEL[eff.mode].toLowerCase()}.`;
  if (modeRank(eff.mode) > modeRank(mine)) return `Raised to “${MODE_LABEL[eff.mode].toLowerCase()}” because your organization requires at least that.`;
  const ownEntry = own.guardrails[id];
  if (eff.fail === "closed" && ownEntry?.fail !== "closed") return "If the check cannot run, requests are refused, because your organization requires it.";
  const ownStage = ownEntry?.stage;
  if (ownStage && eff.stage && eff.stage !== ownStage) return `Also checks ${eff.stage === "both" ? "prompts and answers" : eff.stage === "in" ? "prompts" : "answers"}, because your organization does.`;
  return null;
}

/** "3 guardrails on: watch only 2, refuse 1" style summary line for a card header. */
export function summary(p: Policy): string {
  const on = Object.values(p.guardrails).filter((e) => e.mode !== "off");
  if (!on.length) return "No guardrail is on.";
  const count = (m: Mode) => on.filter((e) => e.mode === m).length;
  const parts = (["flag", "mask", "block"] as const).filter((m) => count(m) > 0).map((m) => `${MODE_LABEL[m].toLowerCase()} ${count(m)}`);
  return `${on.length} ${on.length === 1 ? "guardrail" : "guardrails"} on (${parts.join(", ")}).`;
}


// ---- G14: the routing policy

/** The region names the catalog knows, plus any already chosen, sorted; "global" first because it is the usual one. */
export function regionChoices(known: string[], chosen: string[] | null | undefined): string[] {
  const all = new Set([...known, ...(chosen ?? [])].map((r) => r.toLowerCase()).filter(Boolean));
  return [...all].sort((a, b) => (a === "global" ? -1 : b === "global" ? 1 : a.localeCompare(b)));
}

export function setNoTraining(p: Policy, on: boolean): Policy {
  return { ...p, routing: { noTraining: on, regions: p.routing?.regions ?? null } };
}
/** Add or remove one region from the list; an empty list goes back to "any region". */
export function toggleRegion(p: Policy, region: string, on: boolean): Policy {
  const cur = p.routing?.regions ?? [];
  const next = on ? [...new Set([...cur, region])] : cur.filter((r) => r !== region);
  return { ...p, routing: { noTraining: p.routing?.noTraining ?? false, regions: next.length ? next : null } };
}

/** The sentence under the routing settings of a project when the organization's rules change what applies, or null. */
export function whyRoutingDiffers(own: Policy, effective: Policy): string | null {
  const o = own.routing, e = effective.routing;
  if (!e) return null;
  const parts: string[] = [];
  if (e.noTraining && !o?.noTraining) parts.push("providers that may train on your data are never used, because your organization requires it");
  if (e.regions !== null) {
    const mine = o?.regions ?? null;
    const same = mine !== null && mine.length === e.regions.length && mine.every((r) => e.regions!.includes(r));
    if (!same) parts.push(e.regions.length === 0 ? "no region is allowed: this project's regions and your organization's have none in common" : `only these regions are used: ${e.regions.join(", ")} (your organization's list narrows this project's)`);
  }
  return parts.length ? parts.join("; ") + "." : null;
}

/** "no training on your data; regions eu, us" for a card header, or "" when nothing is restricted. */
export function routingSummary(p: Policy): string {
  const r = p.routing;
  if (!r) return "";
  const parts: string[] = [];
  if (r.noTraining) parts.push("never a provider that may train on your data");
  if (r.regions && r.regions.length) parts.push(`only regions ${r.regions.join(", ")}`);
  return parts.join("; ");
}


// ---- M4: tool allow and deny lists (the tool_abuse guardrail)

export const MAX_TOOL_NAMES = 40;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** What a person typed in the box (names separated by new lines, commas or spaces) as a list, in order, without repeats. */
export function parseToolNames(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
}
export const toolNamesText = (names: string[] | undefined): string => (names ?? []).join("\n");

/** A sentence when a list cannot be saved (the database checks the same), or null. */
export function toolListProblem(p: Policy): string | null {
  const e = p.guardrails[TOOL_ABUSE];
  if (!e || e.mode === "off") return null;
  for (const [label, list] of [["allowed", e.allow], ["refused", e.deny]] as const) {
    if (!list) continue;
    if (list.length > MAX_TOOL_NAMES) return `The list of ${label} tools can hold ${MAX_TOOL_NAMES} names at most.`;
    const bad = list.find((n) => !TOOL_NAME.test(n));
    if (bad) return `“${bad.slice(0, 30)}” is not a tool name: use letters, digits, dots, dashes, colons or underscores (up to 64).`;
  }
  return null;
}

export function setToolList(p: Policy, key: "allow" | "deny", names: string[]): Policy {
  const cur = p.guardrails[TOOL_ABUSE] ?? { mode: "off" as Mode };
  const next: Entry = { ...cur };
  if (names.length) next[key] = names; else delete next[key];
  return { ...p, guardrails: { ...p.guardrails, [TOOL_ABUSE]: next } };
}

/** The sentence under the tool lists when the organization's lists change what applies to this project, or null. */
export function whyToolListsDiffer(own: Policy, effective: Policy): string | null {
  const o = own.guardrails[TOOL_ABUSE], e = effective.guardrails[TOOL_ABUSE];
  if (!e) return null;
  const same = (a?: string[], b?: string[]) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
  const parts: string[] = [];
  if (!same(o?.deny, e.deny)) parts.push(`these tools are also refused: ${(e.deny ?? []).filter((n) => !(o?.deny ?? []).includes(n)).join(", ")}`);
  if (!same(o?.allow, e.allow)) parts.push(e.allow && e.allow.length ? `only these tools are allowed: ${e.allow.join(", ")} (your organization's list narrows this project's)` : "your organization's list of allowed tools applies");
  return parts.length ? parts.join("; ") + "." : null;
}
