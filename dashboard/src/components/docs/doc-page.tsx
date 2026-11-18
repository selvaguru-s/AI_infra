import Link from "next/link";
import { ArrowLeft, ArrowRight, Code2, BookOpen } from "lucide-react";
import { AUDIENCES, hrefOf, neighbours, pairOf, type DocEntry } from "@/lib/docs";

/** One documentation page: breadcrumb, title, summary, a link to the other audience's version, the content, and previous/next. */
export function DocPage({ entry, children }: { entry: DocEntry; children: React.ReactNode }) {
  const pair = pairOf(entry);
  const { prev, next } = neighbours(entry);
  const a = AUDIENCES[entry.audience];
  return (
    <article className="min-w-0" data-doc-page={`${entry.audience}/${entry.slug}`}>
      <nav aria-label="Breadcrumb" className="mb-3 max-w-3xl text-sm text-muted-foreground">
        <Link href="/docs" className="hover:text-foreground">Docs</Link> <span aria-hidden>/</span> <span>{a.title}</span>
      </nav>
      <h1 className="max-w-3xl text-3xl font-semibold tracking-tight">{entry.title}</h1>
      <p className="mt-2 max-w-3xl text-lg text-muted-foreground">{entry.summary}</p>
      {pair && (
        <p data-doc-pair className="mt-4 flex max-w-3xl items-center gap-2 rounded-lg border bg-secondary px-3 py-2 text-sm">
          {entry.audience === "guides" ? <Code2 aria-hidden className="size-4 shrink-0" /> : <BookOpen aria-hidden className="size-4 shrink-0" />}
          <span>{entry.audience === "guides" ? "Building with it? " : "Want it in plain words? "}<Link href={hrefOf(pair)} className="font-medium underline underline-offset-2">{pair.title}</Link> ({AUDIENCES[pair.audience].title.toLowerCase()}).</span>
        </p>
      )}
      <div className="docs-prose mt-8">{children}</div>
      <nav aria-label="Previous and next page" className="mt-12 flex max-w-3xl flex-wrap justify-between gap-3 border-t pt-6 text-sm">
        {prev ? <Link href={hrefOf(prev)} rel="prev" className="inline-flex items-center gap-2 rounded-md border px-3 py-2 hover:bg-secondary"><ArrowLeft aria-hidden className="size-4" /><span><span className="block text-xs text-muted-foreground">Previous</span>{prev.title}</span></Link> : <span />}
        {next ? <Link href={hrefOf(next)} rel="next" className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-right hover:bg-secondary"><span><span className="block text-xs text-muted-foreground">Next</span>{next.title}</span><ArrowRight aria-hidden className="size-4" /></Link> : <span />}
      </nav>
    </article>
  );
}
