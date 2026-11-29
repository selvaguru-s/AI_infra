import type { LucideIcon } from "lucide-react";

/** A table column title with a small decorative icon in front of the words (`end` for right-aligned numeric columns). */
export function Th({ icon: Icon, end, children }: { icon: LucideIcon; end?: boolean; children: React.ReactNode }) {
  return <span className={`inline-flex items-center gap-1.5 ${end ? "justify-end" : ""}`}><Icon aria-hidden className="size-3.5 text-muted-foreground" />{children}</span>;
}
