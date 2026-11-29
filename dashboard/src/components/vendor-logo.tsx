import type { ReactNode } from "react";

/**
 * Small one-colour marks for model vendors and providers, drawn here as simple shapes (not the companies' official artwork),
 * so they follow the text colour in light and dark mode. Decorative: the name is always written next to them.
 * Unknown names fall back to the letter badge in ProviderBadge.
 */
const P = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

const MARKS: Record<string, ReactNode> = {
  openai: <g {...P}><path d="M12 3l7 4v5M19 12v5l-7 4M12 21l-7-4v-5M5 12V7l7-4" /><circle cx="12" cy="12" r="2.5" /></g>,
  anthropic: <g {...P}><path d="M4 20L10 4h4l6 16M7.5 14h9" /></g>,
  meta: <g {...P}><path d="M3 16c0-5 3-9 5-9s3 3 4 5 2 5 4 5 4-3 4-7" /></g>,
  mistral: <g fill="currentColor"><rect x="3" y="4" width="4" height="4" /><rect x="17" y="4" width="4" height="4" /><rect x="3" y="10" width="18" height="4" /><rect x="3" y="16" width="4" height="4" /><rect x="10" y="16" width="4" height="4" /><rect x="17" y="16" width="4" height="4" /></g>,
  microsoft: <g fill="currentColor"><rect x="3" y="3" width="8" height="8" /><rect x="13" y="3" width="8" height="8" /><rect x="3" y="13" width="8" height="8" /><rect x="13" y="13" width="8" height="8" /></g>,
  azure: <g {...P}><path d="M3 19L10 4l4 8-5 7zM14 12l7 7h-9" /></g>,
  google: <g {...P}><path d="M20 12a8 8 0 1 1-2.5-5.8M12 12h8" /></g>,
  deepseek: <g {...P}><path d="M3 12c4-6 11-6 15-2l3 2-3 2c-4 4-11 4-15-2z" /><circle cx="15" cy="11" r="1" fill="currentColor" /></g>,
  xai: <g {...P}><path d="M5 5l14 14M19 5L5 19" /></g>,
  cohere: <g {...P}><circle cx="8" cy="12" r="4" /><path d="M14 8h6M14 12h6M14 16h6" /></g>,
  amazon: <g {...P}><path d="M5 9c0-3 3-5 7-5s7 2 7 5v6M5 9v6M3 18c5 3 13 3 18 0" /></g>,
  nvidia: <g {...P}><path d="M3 12s4-6 9-6 9 6 9 6-4 6-9 6-9-6-9-6z" /><circle cx="12" cy="12" r="2.5" /></g>,
  ai21: <g {...P}><path d="M4 18l5-12 5 12M6 14h6M17 8v10M17 8h3" /></g>,
};

const ALIAS: Record<string, string> = {
  "azure openai": "azure", "azure ai foundry": "azure", foundry: "azure", "microsoft azure": "azure",
  "meta llama": "meta", llama: "meta", "mistral ai": "mistral", "x.ai": "xai", grok: "xai", "google deepmind": "google", gemini: "google",
  aws: "amazon", "amazon bedrock": "amazon", "ai21 labs": "ai21",
};

/** The key of a known mark for a vendor or provider name, or null. */
export function logoKey(name: string | null | undefined): string | null {
  const n = (name ?? "").trim().toLowerCase();
  if (!n) return null;
  if (MARKS[n]) return n;
  if (ALIAS[n]) return ALIAS[n];
  const first = n.split(/[\s/_-]/)[0];
  return MARKS[first] ? first : ALIAS[first] ?? null;
}

export function VendorLogo({ name, className = "size-4" }: { name: string | null | undefined; className?: string }) {
  const key = logoKey(name);
  if (!key) return null;
  return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" className={className}>{MARKS[key]}</svg>;
}
