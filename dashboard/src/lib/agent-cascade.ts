// Module 3.14a: an agent's cascade setting (the `cascade` column of model_profiles). The gateway reads {"model": cheap model, "checks": [...]}:
// the cheap model answers first, the checks look at the answer, and a failed check sends the request once to the agent's normal model.

export const CHECKS = [
  ["empty", "Empty answer"],
  ["refusal", "The model refuses"],
  ["json", "Not valid JSON when JSON was asked for"],
] as const;
export type CheckName = (typeof CHECKS)[number][0];

export type CascadeForm = { enabled: boolean; model: string; checks: CheckName[] };
export const emptyCascade = (): CascadeForm => ({ enabled: false, model: "", checks: CHECKS.map((c) => c[0]) });

const MODEL = /^[a-z0-9@._:/-]{1,200}$/;
const isCheck = (v: unknown): v is CheckName => CHECKS.some((c) => c[0] === v);

/** Reads the stored JSON into form values. `{}`, null or anything unexpected means "off". */
export function cascadeFromJson(raw: unknown): CascadeForm {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (typeof o.model !== "string" || !MODEL.test(o.model)) return emptyCascade();
  const checks = Array.isArray(o.checks) ? o.checks.filter(isCheck) : [];
  return { enabled: true, model: o.model, checks: checks.length ? [...new Set(checks)] : emptyCascade().checks };
}

/** What to store: `{}` when off, else the model and (only when not all three) the checks. */
export function cascadeToJson(c: CascadeForm): Record<string, unknown> {
  if (!c.enabled || !c.model) return {};
  const checks = [...new Set(c.checks)];
  return checks.length === CHECKS.length || checks.length === 0 ? { model: c.model } : { model: c.model, checks };
}

/** An error message for the first problem, or null. `strong` is the agent's own model when it is a specific one. */
export function validateCascade(c: CascadeForm, strong: string | null): string | null {
  if (!c.enabled) return null;
  if (!MODEL.test(c.model)) return "Cheap model: choose the model that answers first.";
  if (strong && c.model === strong) return "Cheap model: choose a different model than the one this agent normally uses.";
  if (c.checks.length === 0) return "Choose at least one check, or turn the cheap model off.";
  return null;
}

/** "gpt-5-nano first, then the normal model if the answer is empty, refused or not valid JSON", or "" when off. */
export function describeCascade(c: CascadeForm): string {
  if (!c.enabled) return "";
  const names = CHECKS.filter(([k]) => c.checks.includes(k)).map(([k]) => ({ empty: "empty", refusal: "refused", json: "not valid JSON" })[k]);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names[0];
  return `${c.model} first, then the normal model if the answer is ${list}`;
}
