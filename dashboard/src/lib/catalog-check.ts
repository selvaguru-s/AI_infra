// The platform-admin catalog check (module: catalog vs providers). Pure helpers: the gateway does the checking, this file only shapes the
// answer for the page. Nothing here changes data and prices are never part of it.

export type CheckStatus = "ok" | "no_credentials" | "auth_failed" | "unavailable" | "no_lister";

export type ProviderCheck = {
  provider: string;
  status: CheckStatus;
  message?: string;
  listed: number;
  checked: number;
  missing: { model: string; provider_model_id: string; priority: number }[];
  found_as: { model: string; provider_model_id: string; found_as: string }[];
  extra: { id: string; context_length?: number }[];
  extra_total: number;
  differs: { model: string; provider_model_id: string; field: "context" | "max_output"; ours: number; theirs: number }[];
  notes: string[];
};

export type CatalogReport = { checked_at: string; providers: ProviderCheck[] };

export type Tone = "good" | "warn" | "bad" | "neutral";

/** One plain-words line per provider and the colour of its label. Broken routes are the thing that matters, so they decide the tone. */
export function summarize(p: ProviderCheck): { tone: Tone; label: string } {
  switch (p.status) {
    case "no_credentials": return { tone: "neutral", label: "Not checked: no platform key" };
    case "auth_failed": return { tone: "bad", label: "The platform key was rejected" };
    case "unavailable": return { tone: "warn", label: "Could not list models" };
    case "no_lister": return { tone: "neutral", label: "Cannot be checked yet" };
  }
  const n = p.missing.length;
  if (n > 0) return { tone: "bad", label: n === 1 ? "1 route not found at the provider" : `${n} routes not found at the provider` };
  if (p.differs.length > 0 || p.notes.length > 0) return { tone: "warn", label: "All routes found, with notes" };
  return { tone: "good", label: p.checked === 0 ? "Nothing to check" : "All routes found" };
}

/** The headline over all providers, for the card. */
export function headline(r: CatalogReport): string {
  const checked = r.providers.filter((p) => p.status === "ok");
  const broken = checked.reduce((n, p) => n + p.missing.length, 0);
  const skipped = r.providers.length - checked.length;
  const parts = [`${checked.length} of ${r.providers.length} providers checked`];
  parts.push(broken === 0 ? "no broken routes" : broken === 1 ? "1 broken route" : `${broken} broken routes`);
  if (skipped > 0) parts.push(`${skipped} not checked`);
  return parts.join(" · ");
}

export function describeDiff(d: ProviderCheck["differs"][number]): string {
  const what = d.field === "context" ? "context size" : "maximum output";
  return `${d.model}: we say ${what} ${d.ours.toLocaleString("en-US")}, the provider says ${d.theirs.toLocaleString("en-US")}`;
}
