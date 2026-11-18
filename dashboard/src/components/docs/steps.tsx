/** A numbered list of short steps. */
export function Steps({ children }: { children: React.ReactNode }) {
  return <ol data-steps className="space-y-2">{children}</ol>;
}
