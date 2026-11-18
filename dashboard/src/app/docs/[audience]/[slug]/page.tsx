import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocPage } from "@/components/docs/doc-page";
import { CONTENT } from "@/docs";
import { DOCS, findDoc } from "@/lib/docs";

export function generateStaticParams() {
  return DOCS.map((d) => ({ audience: d.audience, slug: d.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ audience: string; slug: string }> }): Promise<Metadata> {
  const { audience, slug } = await params;
  const d = findDoc(audience, slug);
  return d ? { title: `${d.title} · AI Gateway docs`, description: d.summary } : {};
}

export default async function DocsArticle({ params }: { params: Promise<{ audience: string; slug: string }> }) {
  const { audience, slug } = await params;
  const entry = findDoc(audience, slug);
  const Content = CONTENT[audience]?.[slug];
  if (!entry || !Content) notFound();
  return <DocPage entry={entry}><Content /></DocPage>;
}
