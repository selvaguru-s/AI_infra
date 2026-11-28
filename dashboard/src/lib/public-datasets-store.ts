import "server-only";
import { hubUrl, parseHfDatasets, RESULT_LIMIT, topUseCases, useCaseToQuery, type PublicDataset, type Sort } from "@/lib/public-datasets";
import { loadSummary } from "@/lib/training-store";
import type { createClient } from "@/lib/supabase/server";

type Supa = Awaited<ReturnType<typeof createClient>>;

/** The Hub address. HF_HUB_URL points at a mock in dev and tests; production uses the real Hub. */
export const hubBase = () => process.env.HF_HUB_URL || "https://huggingface.co";

/** One search on the Hub (a public list, no key). Cached for an hour; a failure is a plain sentence, never an exception. */
export async function searchHub(q: { search?: string; filter?: string; sort?: Sort }): Promise<{ ok: true; items: PublicDataset[] } | { ok: false; error: string }> {
  try {
    const r = await fetch(hubUrl(hubBase(), q), { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000), next: { revalidate: 3600 } });
    if (!r.ok) return { ok: false, error: `The dataset hub answered with an error (${r.status}). Try again later.` };
    return { ok: true, items: parseHfDatasets(await r.json()).slice(0, RESULT_LIMIT) };
  } catch {
    return { ok: false, error: "The dataset hub could not be reached right now. Try again later." };
  }
}

export async function loadSuggestSwitch(supabase: Supa, projectId: string): Promise<boolean> {
  const { data } = await supabase.from("project_training_settings").select("suggest_public_datasets").eq("project_id", projectId).maybeSingle();
  return data?.suggest_public_datasets === true;
}

export type Suggestion = { useCase: string; percent: number; label: string; items: PublicDataset[]; error: string | null };

/** For the project's top use cases (only the fixed words go out): the best public datasets for each. Empty without labelled traffic. */
export async function suggestFromTraffic(orgId: string, projectId: string): Promise<{ suggestions: Suggestion[]; trafficError: boolean }> {
  let counts: { k: string; n: number }[];
  try { counts = (await loadSummary(orgId, projectId, { range: "30d" }, null)).byUseCase; } catch { return { suggestions: [], trafficError: true }; }
  const top = topUseCases(counts);
  const suggestions = await Promise.all(top.map(async (t) => {
    const uq = useCaseToQuery(t.useCase)!;
    const r = await searchHub({ filter: uq.filter, search: uq.search });
    return { useCase: t.useCase, percent: t.percent, label: uq.label, items: r.ok ? r.items.slice(0, 5) : [], error: r.ok ? null : r.error };
  }));
  return { suggestions, trafficError: false };
}
