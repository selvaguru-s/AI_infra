import Link from "next/link";
import type { ReactNode } from "react";

/** One number with a label and an optional link. `tone` colors the value when it carries meaning (credit left, errors). */
export function StatCard({ label, value, href, linkText, tone, children }: { label: string; value: ReactNode; href?: string; linkText?: string; tone?: "good" | "bad"; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-[var(--radius-card)] border border-border bg-surface p-4 shadow-[var(--shadow-card)]">
      <span className="text-sm text-muted">{label}</span>
      <span className={`font-display text-3xl font-semibold tracking-tight ${tone === "good" ? "text-success" : tone === "bad" ? "text-danger" : ""}`}>{value}</span>
      {children}
      {href && <Link href={href} className="mt-1 w-fit text-sm text-accent hover:underline">{linkText ?? "Open"}</Link>}
    </div>
  );
}
