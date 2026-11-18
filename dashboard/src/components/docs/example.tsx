/** A worked example with real numbers: say what is assumed, show the arithmetic, say what it means. */
export function Example({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section data-example aria-label={`Example: ${title}`} className="rounded-xl border bg-card p-5 text-sm leading-relaxed">
      <p className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Worked example</p>
      <h3 className="!mt-0 text-base font-semibold">{title}</h3>
      <div className="mt-3 space-y-3 [&_p]:text-sm">{children}</div>
    </section>
  );
}
