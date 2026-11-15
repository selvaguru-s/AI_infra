"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { PAGE_HELP } from "@/lib/help";

/** A one-line “what is this page for?” under the top bar. It can be dismissed per page (remembered in this browser only). */
export function PageHelp() {
  const pathname = usePathname();
  const key = Object.keys(PAGE_HELP).filter((k) => (k === "/" ? pathname === "/" : pathname.startsWith(k))).sort((a, b) => b.length - a.length)[0];
  const [hidden, setHidden] = useState(true); // hidden until we know (no flash for people who dismissed it)
  useEffect(() => {
    try { setHidden(!key || localStorage.getItem(`gw-help-off:${key}`) === "1"); } catch { setHidden(!key); }
  }, [key]);
  if (!key || hidden) return null;
  const h = PAGE_HELP[key];
  const dismiss = () => { try { localStorage.setItem(`gw-help-off:${key}`, "1"); } catch { /* private mode: just hide for now */ } setHidden(true); };
  return (
    <div role="note" aria-label={`About ${h.title}`} data-testid="page-help" className="flex items-start gap-3 border-b border-border bg-accent/5 px-4 py-2 text-sm md:px-8">
      <span aria-hidden>ⓘ</span>
      <p className="flex-1"><b>{h.title}:</b> {h.text} <Link href="/help" className="text-accent hover:underline">More help</Link></p>
      <button type="button" onClick={dismiss} aria-label={`Hide the help note for ${h.title}`} className="text-muted hover:text-foreground">✕</button>
    </div>
  );
}
