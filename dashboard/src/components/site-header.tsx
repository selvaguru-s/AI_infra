import Link from "next/link";
import { Button } from "@gateway/ui/components/ui/button";
import { ThemeSwitch } from "@/components/theme-switch";

const widthOf = (wide?: boolean) => (wide ? "max-w-[90rem] px-4 sm:px-6 lg:px-8" : "max-w-7xl px-4 sm:px-6");

/** Top navigation for the public pages (models catalog, status), like a product website. `current` marks the page you are on (aria-current), `wide` matches a wider page. */
export function SiteHeader({ signedIn, current, wide }: { signedIn: boolean; current?: "/models" | "/docs" | "/status"; wide?: boolean }) {
  const here = (href: string) => (current === href ? ({ "aria-current": "page" } as const) : {});
  return (
    <header className="sticky top-0 z-30 border-b bg-background/90 backdrop-blur">
      <div className={`mx-auto flex h-14 items-center gap-6 ${widthOf(wide)}`}>
        <Link href={signedIn ? "/" : "/models"} className="flex shrink-0 items-center gap-2 font-semibold whitespace-nowrap tracking-tight">
          <span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>
          AI Gateway
        </Link>
        <nav aria-label="Site" className="hidden items-center gap-5 text-sm text-muted-foreground sm:flex">
          <Link href="/models" className="hover:text-foreground" {...here("/models")}>Models</Link>
          <Link href="/docs" className="hover:text-foreground" {...here("/docs")}>Docs</Link>
          <Link href="/status" className="hover:text-foreground" {...here("/status")}>Status</Link>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSwitch />
          {signedIn ? (
            <Button asChild size="sm"><Link href="/">Dashboard</Link></Button>
          ) : (
            <>
              <Button asChild variant="ghost" size="sm" className="max-sm:hidden"><Link href="/login">Log in</Link></Button>
              <Button asChild size="sm"><Link href="/login">Get started</Link></Button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

export function SiteFooter({ wide }: { wide?: boolean }) {
  return (
    <footer className="border-t">
      <div className={`mx-auto flex flex-wrap items-center justify-between gap-3 py-6 text-sm text-muted-foreground ${widthOf(wide)}`}>
        <span>AI Gateway: one API for every model.</span>
        <nav aria-label="Footer" className="flex gap-4">
          <Link href="/models" className="hover:text-foreground">Models</Link>
          <Link href="/docs" className="hover:text-foreground">Docs</Link>
          <Link href="/status" className="hover:text-foreground">System status</Link>
        </nav>
      </div>
    </footer>
  );
}
