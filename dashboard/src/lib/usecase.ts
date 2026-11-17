// Use-case labels (module 3.11b): the names the gateway writes into the request log (internal/usecase) and how they are shown.
export const USE_CASES = [
  ["tool_use", "Tool use"], ["vision", "Images (vision)"], ["extraction", "Extraction"], ["classification", "Classification"], ["code", "Code"], ["creative", "Creative writing"],
  ["qa", "Question answering"], ["reasoning", "Reasoning"], ["rewriting", "Rewriting"], ["summarization", "Summarization"], ["translation", "Translation"], ["other", "Other"],
] as const;

export const NOT_LABELLED = "none"; // filter value for requests without a label (failed, system-key, too large or not yet classified)

const NAMES: Record<string, string> = Object.fromEntries(USE_CASES);

/** A person-friendly name for a stored label ("" = not labelled). */
export function useCaseLabel(id: string): string {
  if (id === "") return "Not labelled";
  return NAMES[id] ?? id;
}

export const isUseCaseFilter = (v: string): boolean => v === NOT_LABELLED || v in NAMES;

export const DIFFICULTY_WORDS = ["", "Very easy", "Easy", "Medium", "Hard", "Very hard"] as const;
