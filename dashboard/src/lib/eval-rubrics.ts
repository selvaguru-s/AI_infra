// Built-in judging rubrics (module 3.9a). A run stores a COPY of the text it used, so changing this file never changes old runs.

export type RubricKind = "correctness" | "helpfulness" | "format_match" | "custom";

export const BUILTIN_RUBRICS: Record<Exclude<RubricKind, "custom">, { label: string; instructions: string }> = {
  correctness: {
    label: "Correctness",
    instructions: "Judge whether the answer is factually correct and actually answers what the user asked. If an expected answer is given, the answer should say the same thing (wording may differ). Penalize wrong facts, made-up details and answers that miss the question.",
  },
  helpfulness: {
    label: "Helpfulness",
    instructions: "Judge how useful the answer is to the person who asked: does it solve their problem, is it clear and complete without padding, and does it avoid needless refusals or vague advice.",
  },
  format_match: {
    label: "Format match",
    instructions: "Judge whether the answer follows the requested format: structure, length, language, tone and, if asked for, valid JSON or the exact layout shown by the expected answer. Content accuracy matters less than matching the format.",
  },
};

export const RUBRIC_KINDS = ["correctness", "helpfulness", "format_match", "custom"] as const;
export const MIN_RUBRIC_CHARS = 10;
export const MAX_RUBRIC_CHARS = 4000;

/** The instructions a run will use, or a plain-words problem. `custom` is the text typed or loaded from a saved rubric. */
export function resolveRubric(kind: string, customText: string | undefined): { ok: true; kind: RubricKind; text: string } | { ok: false; error: string } {
  if (kind === "custom") {
    const t = (customText ?? "").trim();
    if (t.length < MIN_RUBRIC_CHARS) return { ok: false, error: `Write the judging instructions (at least ${MIN_RUBRIC_CHARS} characters).` };
    if (t.length > MAX_RUBRIC_CHARS) return { ok: false, error: `The judging instructions can be up to ${MAX_RUBRIC_CHARS} characters.` };
    return { ok: true, kind, text: t };
  }
  if (kind === "correctness" || kind === "helpfulness" || kind === "format_match") return { ok: true, kind, text: BUILTIN_RUBRICS[kind].instructions };
  return { ok: false, error: "Choose a judging rubric." };
}
