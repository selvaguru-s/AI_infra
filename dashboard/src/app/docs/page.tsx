import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, BookOpen, Code2 } from "lucide-react";
import { RequestPathDiagram } from "@/components/docs/diagrams";
import { AUDIENCES, entriesOf, hrefOf, type Audience } from "@/lib/docs";

export const metadata: Metadata = { title: "Documentation · AI Gateway", description: "How AI Gateway works, in plain words and for developers." };

const ICON = { guides: BookOpen, developers: Code2 } as const;

export default function DocsHome() {
  return (
    <div className="space-y-12" data-docs-home>
      <header>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">AI Gateway documentation</h1>
        <p className="mt-3 max-w-2xl text-lg text-muted-foreground">
          One door to every AI model. Your app keeps its code; the gateway adds spending limits, backups when a provider fails, saved answers, and tools that find a cheaper model that is still good enough.
        </p>
      </header>

      <section aria-labelledby="paths-h" className="grid gap-4 sm:grid-cols-2">
        <h2 id="paths-h" className="sr-only">Choose where to start</h2>
        {(["guides", "developers"] as Audience[]).map((a) => {
          const Icon = ICON[a];
          const first = entriesOf(a)[0];
          return (
            <Link key={a} href={hrefOf(first)} data-path={a} className="group flex flex-col gap-3 rounded-xl border bg-card p-5 hover:bg-secondary">
              <Icon aria-hidden className="size-6" />
              <div>
                <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{AUDIENCES[a].cta}</p>
                <p className="text-xl font-semibold">{AUDIENCES[a].title}</p>
              </div>
              <p className="text-sm text-muted-foreground">{AUDIENCES[a].blurb}</p>
              <span className="mt-auto inline-flex items-center gap-1 text-sm font-medium">Start with “{first.title}” <ArrowRight aria-hidden className="size-4 transition-transform group-hover:translate-x-0.5" /></span>
            </Link>
          );
        })}
      </section>

      <section aria-labelledby="how-h" className="space-y-4">
        <h2 id="how-h" className="text-xl font-semibold">How it works in one picture</h2>
        <RequestPathDiagram />
      </section>

      {(["guides", "developers"] as Audience[]).map((a) => (
        <section key={a} aria-labelledby={`${a}-h`} className="space-y-4">
          <h2 id={`${a}-h`} className="text-xl font-semibold">{AUDIENCES[a].title}</h2>
          <ul className="grid gap-3 sm:grid-cols-2">
            {entriesOf(a).map((d) => (
              <li key={d.slug}>
                <Link href={hrefOf(d)} className="block h-full rounded-lg border p-4 hover:bg-secondary">
                  <span className="font-medium">{d.title}</span>
                  <span className="mt-1 block text-sm text-muted-foreground">{d.summary}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
