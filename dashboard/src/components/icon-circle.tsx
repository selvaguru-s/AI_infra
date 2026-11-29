import type { LucideIcon } from "lucide-react";

/** A small round tile with an icon in it, for stat cards and quick actions. Decorative: the words next to it carry the meaning. */
export function IconCircle({ icon: Icon, className = "" }: { icon: LucideIcon; className?: string }) {
  return (
    <span aria-hidden className={`flex size-10 shrink-0 items-center justify-center rounded-full border bg-[color:var(--brand-soft)] text-[color:var(--brand-text)] ${className}`}>
      <Icon className="size-[1.125rem]" />
    </span>
  );
}
