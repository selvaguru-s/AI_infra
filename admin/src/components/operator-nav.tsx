"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { LogOut } from "lucide-react";
import { signOut } from "@/app/actions";
import { ThemeSwitch } from "@/components/theme-switch";
import { Button } from "@gateway/ui/components/ui/button";

const LINKS = [["/catalog", "Catalog"], ["/prices", "Prices"], ["/pricing", "Pricing"], ["/base-models", "Base models"], ["/own-models", "Own models"]] as const;

/** The top bar of the operator app: where you are, who you are, sign out. It is deliberately plain and unlike the customer sidebar. */
export function OperatorNav({ email }: { email: string }) {
  const path = usePathname();
  return (
    <header className="border-b">
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-2 font-semibold">
          <span aria-hidden className="flex size-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">AG</span>
          Operator
        </div>
        <nav aria-label="Operator" className="flex items-center gap-1">
          {LINKS.map(([href, label]) => (
            <Link key={href} href={href} aria-current={path.startsWith(href) ? "page" : undefined}
              className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-secondary hover:text-foreground aria-[current=page]:bg-secondary aria-[current=page]:font-medium aria-[current=page]:text-foreground">
              {label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <span className="hidden text-sm text-muted-foreground sm:inline" data-testid="operator-email">{email}</span>
          <ThemeSwitch />
          <form action={signOut}>
            <Button type="submit" variant="outline" size="sm"><LogOut aria-hidden className="size-4" />Sign out</Button>
          </form>
        </div>
      </div>
    </header>
  );
}
