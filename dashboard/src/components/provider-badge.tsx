/** The small black-and-white letter badge shown where other products show a logo. Decorative: the provider's name is always written next to it. */
export function ProviderBadge({ badge, className = "" }: { badge: string; className?: string }) {
  return (
    <span aria-hidden="true" className={`inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md border bg-secondary px-1 text-[10px] font-semibold leading-none ${className}`}>
      {badge}
    </span>
  );
}
