// Public dataset suggestions (F23): pure, client-safe logic for looking up open datasets on the Hugging Face Hub.
// PRIVACY: the only things that ever leave the gateway are (a) words the person typed into the search box and (b) one of the fixed
// use-case words below. Never a prompt, an answer or any other content of a customer.

export type UseCaseQuery = { label: string; filter?: string; search?: string };

/** The fixed use-case words the gateway labels traffic with (gateway/internal/scores), and what to ask the Hub for each. */
export const USE_CASE_QUERIES: Record<string, UseCaseQuery> = {
  classification: { label: "Classification", filter: "task_categories:text-classification" },
  extraction: { label: "Extraction", filter: "task_categories:token-classification" },
  qa: { label: "Question answering", filter: "task_categories:question-answering" },
  summarization: { label: "Summarization", filter: "task_categories:summarization" },
  translation: { label: "Translation", filter: "task_categories:translation" },
  code: { label: "Code", search: "code instruction" },
  creative: { label: "Creative writing", search: "creative writing" },
  reasoning: { label: "Reasoning", search: "reasoning chain of thought" },
  rewriting: { label: "Rewriting", search: "paraphrase rewrite" },
  tool_use: { label: "Tool use", search: "function calling" },
  vision: { label: "Vision", filter: "task_categories:image-text-to-text" },
  other: { label: "General instructions", search: "instruction chat" },
};

export const SORTS = { downloads: "Most downloaded", likes: "Most liked", lastModified: "Recently updated" } as const;
export type Sort = keyof typeof SORTS;
export const cleanSort = (v: string | undefined | null): Sort => (v === "likes" || v === "lastModified" ? v : "downloads");

/** What the page shows before anyone searches: the popular chat and instruction datasets. */
export const BROWSE_USE_CASE = "other";

export const MAX_SEARCH_LENGTH = 60;
export const RESULT_LIMIT = 20;

/** The text the person typed, cleaned for the query string; empty when there is nothing usable. */
export function cleanSearch(raw: string | undefined | null): string {
  return (raw ?? "").replace(/[^\p{L}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_SEARCH_LENGTH);
}

/** Query for one use-case word; null for any word that is not in the fixed list (free text never goes out through this door). */
export function useCaseToQuery(useCase: string): UseCaseQuery | null {
  return Object.prototype.hasOwnProperty.call(USE_CASE_QUERIES, useCase) ? USE_CASE_QUERIES[useCase] : null;
}

/** The Hub list URL for a search. `base` comes from HF_HUB_URL (a mock in dev and tests). */
export function hubUrl(base: string, q: { search?: string; filter?: string; sort?: Sort }): string {
  const u = new URL(base);
  u.pathname = `${u.pathname.replace(/\/$/, "")}/api/datasets`;
  const search = cleanSearch(q.search);
  if (search) u.searchParams.set("search", search);
  if (q.filter && /^[a-z_]+:[a-z0-9-]+$/.test(q.filter)) u.searchParams.set("filter", q.filter);
  u.searchParams.set("sort", cleanSort(q.sort));
  u.searchParams.set("direction", "-1");
  u.searchParams.set("limit", String(RESULT_LIMIT));
  return u.toString();
}

export type PublicDataset = { id: string; url: string; downloads: number; likes: number; updated: string | null; licence: string; tasks: string[]; size: string | null; chatFit: boolean };

// Chat fit is a hint, not a promise: only tags or a name that say conversation or instructions count. A plain text-generation or
// question-answering tag does not (a pile of articles has it too).
const CHAT_TAG = /^(task_categories:conversational|task_ids:dialogue-modeling|task_ids:dialogue-generation|format:instruction)$|(^|[:_-])(instruction|instructions|instruct|chat|dialog|dialogue|conversation|conversational|sft)([_-]|$)/i;
const CHAT_NAME = /(^|[\/_.-])(chat|instruct|instruction|instructions|dialog|dialogue|conversation|conversations|sft|alpaca|sharegpt|ultrachat)([_.-]|$)/i;
export const looksLikeChatData = (id: string, tags: string[]): boolean => CHAT_NAME.test(id) || tags.some((t) => !t.startsWith("license:") && !t.startsWith("size_categories:") && CHAT_TAG.test(t));

/** "mit" -> "MIT", "cc-by-4.0" -> "CC-BY-4.0"; no licence tag -> a plain warning in words. */
export function licenceText(tags: string[]): string {
  const t = tags.find((x) => x.startsWith("license:"));
  if (!t) return "Unknown: check before use";
  const v = t.slice("license:".length);
  const known: Record<string, string> = { mit: "MIT", "apache-2.0": "Apache-2.0", "cc-by-4.0": "CC-BY-4.0", "cc-by-sa-4.0": "CC-BY-SA-4.0", "cc0-1.0": "CC0-1.0", "cc-by-nc-4.0": "CC-BY-NC-4.0 (no commercial use)", "odc-by": "ODC-By", openrail: "OpenRAIL", unknown: "Unknown: check before use", other: "Other: read the terms" };
  return known[v] ?? v.toUpperCase();
}

/** Reads the Hub's list answer defensively: anything that is not a plain public dataset row is dropped. */
export function parseHfDatasets(json: unknown): PublicDataset[] {
  if (!Array.isArray(json)) return [];
  const out: PublicDataset[] = [];
  for (const r of json) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "string" || !/^[A-Za-z0-9][\w.-]*(\/[\w.-]+)?$/.test(o.id) || o.private === true || o.disabled === true) continue;
    const tags = Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === "string").slice(0, 200) : [];
    const size = tags.find((t) => t.startsWith("size_categories:"));
    out.push({
      id: o.id, url: `https://huggingface.co/datasets/${o.id}`,
      downloads: Number.isFinite(Number(o.downloads)) ? Number(o.downloads) : 0, likes: Number.isFinite(Number(o.likes)) ? Number(o.likes) : 0,
      updated: typeof o.lastModified === "string" ? o.lastModified.slice(0, 10) : null,
      licence: licenceText(tags), tasks: tags.filter((t) => t.startsWith("task_categories:")).map((t) => t.slice("task_categories:".length)).slice(0, 4),
      size: size ? size.slice("size_categories:".length) : null, chatFit: looksLikeChatData(o.id, tags),
    });
  }
  return out;
}

/** The use cases worth searching for: the labelled ones from the project's traffic, in the fixed list, most used first (at most 3). Shares in percent. */
export function topUseCases(counts: { k: string; n: number }[], max = 3): { useCase: string; percent: number }[] {
  const usable = counts.filter((c) => c.n > 0 && useCaseToQuery(c.k));
  const total = counts.reduce((a, c) => a + c.n, 0);
  if (total === 0) return [];
  return usable.sort((a, b) => b.n - a.n).slice(0, max).map((c) => ({ useCase: c.k, percent: Math.round((c.n / total) * 100) }));
}
