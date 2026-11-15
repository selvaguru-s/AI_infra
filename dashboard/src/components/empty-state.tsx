"use client";

import type { LucideIcon } from "lucide-react";
import { EmptyState as HeroEmptyState } from "@heroui/react";

/** An empty list that says what it is for and what to do next. */
export function EmptyState({ icon: Icon, title, hint, action }: { icon?: LucideIcon; title: string; hint?: string; action?: React.ReactNode }) {
  return (
    <HeroEmptyState className="flex flex-col items-center gap-2 py-8 text-center">
      {Icon && <span aria-hidden className="flex size-11 items-center justify-center rounded-2xl bg-accent/15 text-accent-ink"><Icon size={22} /></span>}
      <p className="font-medium">{title}</p>
      {hint && <p className="max-w-sm text-sm text-muted">{hint}</p>}
      {action}
    </HeroEmptyState>
  );
}
