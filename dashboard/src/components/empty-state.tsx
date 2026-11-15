import type { LucideIcon } from "lucide-react";

/** An empty list that says what it is for and what to do next. */
export function EmptyState({ icon: Icon, title, hint, action }: { icon?: LucideIcon; title: string; hint?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 py-10 text-center">
      {Icon && <span aria-hidden className="flex size-10 items-center justify-center rounded-lg border bg-secondary text-muted-foreground"><Icon className="size-5" /></span>}
      <p className="text-sm font-medium">{title}</p>
      {hint && <p className="max-w-sm text-sm text-muted-foreground">{hint}</p>}
      {action}
    </div>
  );
}
