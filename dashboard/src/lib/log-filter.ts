// What the AI provider's own content filter did to a request (G1), in plain words for the Logs drawer.
// `filtered` is "input" (the prompt was blocked), "output" (the answer was filtered or cut) or "" (nothing);
// `detail` is the compact JSON the gateway logged, e.g. {"hate":"high","jailbreak":"detected"}.

const NAMES: Record<string, string> = {
  hate: "hate",
  sexual: "sexual content",
  violence: "violence",
  self_harm: "self-harm",
  jailbreak: "jailbreak attempt",
  indirect_attack: "indirect prompt attack",
  protected_material_text: "protected text",
  protected_material_code: "protected code",
  profanity: "profanity",
};

export function filterCategories(detail: string): string[] {
  if (!detail) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(detail); } catch { return []; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  return Object.entries(parsed as Record<string, unknown>)
    .filter(([, v]) => typeof v === "string")
    .map(([k, v]) => `${NAMES[k] ?? k.replace(/_/g, " ")}${v === "detected" ? "" : ` (${v})`}`)
    .sort();
}

/** "" when nothing was filtered. */
export function describeFilter(filtered: string, detail: string): string {
  if (filtered !== "input" && filtered !== "output") return "";
  const what = filtered === "input" ? "Blocked the prompt" : "Filtered or cut the answer";
  const cats = filterCategories(detail);
  return cats.length ? `${what}: ${cats.join(", ")}` : what;
}
