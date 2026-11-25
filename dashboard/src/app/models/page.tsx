import type { Metadata } from "next";
import { ModelsBrowser } from "@/components/models/models-browser";
import { loadCatalog } from "@/lib/catalog";

export const metadata: Metadata = { title: "Models | AI Gateway", description: "Every model you can call through AI Gateway, with prices, context sizes and capabilities." };

export default async function ModelsPage() {
  const catalog = await loadCatalog({ planned: true });
  return <ModelsBrowser models={catalog.models} signedIn={catalog.viewer.signedIn} />;
}
