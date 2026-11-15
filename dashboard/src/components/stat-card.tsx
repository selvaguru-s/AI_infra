import Link from "next/link";
import type { ReactNode } from "react";

/** One number with a label and an optional link. `tone` marks a value that carries meaning (credit left, errors). */
export function StatCard({ label, value, href, linkText, tone, children }: { label: string; value: ReactNode; href?: string; linkText?: string; tone?: "good" | "bad"; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border bg-card p-4">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className={`font-mono text-2xl font-semibold tracking-tight ${tone === "bad" ? "text-destructive" : ""}`}>{value}</span>
      {children}
      {href && <Link href={href} className="mt-1 w-fit text-sm underline-offset-4 hover:underline">{linkText ?? "Open"} →</Link>}
    </div>
  );
}
