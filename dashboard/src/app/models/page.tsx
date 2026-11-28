import type { Metadata } from "next";
import { Suspense } from "react";
import { ModelsBrowser } from "@/components/models/models-browser";
import { ModelsSkeleton } from "@/components/models/models-skeleton";
import { YourModels } from "@/components/models/your-models";
import { loadCatalog } from "@/lib/catalog";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Models | AI Gateway", description: "Every model you can call through AI Gateway, with prices, context sizes and capabilities." };

export default function ModelsPage() {
  return <Suspense fallback={<ModelsSkeleton />}><ModelsContent /></Suspense>;
}

async function ModelsContent() {
  const catalog = await loadCatalog({ planned: true });
  // the organization's own trained models (live only: a delivered model stays switched off until it goes live); the request each one came from
  const mine = catalog.models.filter((m) => m.ownedByOrg && m.kind === "chat");
  const requests: Record<string, string> = {};
  if (mine.length > 0 && catalog.viewer.signedIn) {
    const supabase = await createClient();
    const { data } = await supabase.from("own_model_requests").select("id, name, version").eq("status", "live").in("name", mine.map((m) => m.id.replace(/-v\d+$/, "")));
    for (const r of data ?? []) requests[`${r.name}-v${r.version}`] = r.id as string;
  }
  return (
    <>
      <YourModels models={mine} requests={requests} />
      <ModelsBrowser models={catalog.models.filter((m) => !m.ownedByOrg)} signedIn={catalog.viewer.signedIn} />
    </>
  );
}
