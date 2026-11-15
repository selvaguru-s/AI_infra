import Link from "next/link";
import { GLOSSARY, PAGE_HELP } from "@/lib/help";
import { getContext } from "@/lib/data";
import { navFor } from "@/lib/roles";

export default async function HelpPage() {
  const ctx = await getContext();
  const visible = new Set(navFor(ctx.role).map((n) => n.href));
  const pages = Object.entries(PAGE_HELP).filter(([href]) => visible.has(href));
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Help</h1>
        <p className="mt-1 text-sm text-muted">What each page is for, and what the technical words mean. Only pages your role can open are listed.</p>
      </div>
      <section aria-labelledby="pages-h">
        <h2 id="pages-h" className="mb-3 text-lg font-semibold">The pages</h2>
        <dl className="flex flex-col gap-3">
          {pages.map(([href, p]) => (
            <div key={href}><dt className="font-medium"><Link href={href} className="text-accent hover:underline">{p.title}</Link></dt><dd className="text-sm text-muted">{p.text}</dd></div>
          ))}
        </dl>
      </section>
      <section aria-labelledby="words-h">
        <h2 id="words-h" className="mb-3 text-lg font-semibold">Words you will see</h2>
        <dl className="flex flex-col gap-3">
          {Object.values(GLOSSARY).sort((a, b) => a.term.localeCompare(b.term)).map((g) => (
            <div key={g.term}><dt className="font-medium">{g.term}</dt><dd className="text-sm text-muted">{g.meaning}</dd></div>
          ))}
        </dl>
      </section>
    </div>
  );
}
