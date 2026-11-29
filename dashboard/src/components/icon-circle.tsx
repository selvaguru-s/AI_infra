import type { LucideIcon } from "lucide-react";

/** A small round tile with an icon in it, for stat cards and quick actions. Decorative: the words next to it carry the meaning. */
export function IconCircle({ icon: Icon, size = "md" }: { icon: LucideIcon; size?: "sm" | "md" }) {
  const box = size === "sm" ? "size-8" : "size-10";
  return (
    <span aria-hidden className={`flex ${box} shrink-0 items-center justify-center rounded-full border bg-[color:var(--brand-soft)] text-[color:var(--brand-text)]`}>
      <Icon className={size === "sm" ? "size-4" : "size-[1.125rem]"} />
    </span>
  );
}
