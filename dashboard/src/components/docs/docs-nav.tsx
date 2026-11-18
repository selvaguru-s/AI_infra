"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AUDIENCES, DOCS, hrefOf, type Audience } from "@/lib/docs";

function List({ onNavigate }: { onNavigate?: () => void }) {
  const path = usePathname();
  return (
    <nav aria-label="Documentation" className="space-y-6 text-sm">
      {(["guides", "developers"] as Audience[]).map((a) => (
        <div key={a}>
          <p className="mb-2 px-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{AUDIENCES[a].title}</p>
          <ul className="space-y-0.5">
            {DOCS.filter((d) => d.audience === a).map((d) => {
              const href = hrefOf(d);
              const current = path === href;
              return (
                <li key={href}>
                  <Link href={href} onClick={onNavigate} aria-current={current ? "page" : undefined}
                    className={`block rounded-md px-2 py-1.5 ${current ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground"}`}>{d.title}</Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

/** Sidebar on wide screens; a collapsible menu on phones. */
export function DocsNav() {
  return (
    <>
      <details className="rounded-lg border p-3 lg:hidden" data-docs-menu>
        <summary className="cursor-pointer text-sm font-medium">Documentation menu</summary>
        <div className="mt-3"><List /></div>
      </details>
      <div className="sticky top-20 hidden max-h-[calc(100vh-6rem)] overflow-y-auto lg:block" data-docs-sidebar><List /></div>
    </>
  );
}
