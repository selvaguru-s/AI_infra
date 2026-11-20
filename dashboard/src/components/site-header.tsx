import Link from "next/link";
import { Button } from "@gateway/ui/components/ui/button";
import { ThemeSwitch } from "@/components/theme-switch";

/** Top navigation for the public pages (models catalog, status), like a product website. */
export function SiteHeader({ signedIn }: { signedIn: boolean }) {
  return (
    <header className="sticky top-0 z-30 border-b bg-background/90 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-6 px-4 sm:px-6">
        <Link href={signedIn ? "/" : "/models"} className="flex shrink-0 items-center gap-2 font-semibold whitespace-nowrap tracking-tight">
          <span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>
          AI Gateway
        </Link>
        <nav aria-label="Site" className="hidden items-center gap-5 text-sm text-muted-foreground sm:flex">
          <Link href="/models" className="hover:text-foreground">Models</Link>
          <Link href="/docs" className="hover:text-foreground">Docs</Link>
          <Link href="/status" className="hover:text-foreground">Status</Link>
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

export function SiteFooter() {
  return (
    <footer className="border-t">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-6 text-sm text-muted-foreground sm:px-6">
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
