import { VendorLogo, logoKey } from "@/components/vendor-logo";

/** The small tile shown where other products show a logo: a one-colour vendor mark when we have one for `name`, otherwise the two-letter badge. Decorative: the provider's name is always written next to it. */
export function ProviderBadge({ badge, name, className = "" }: { badge: string; name?: string | null; className?: string }) {
  const logo = logoKey(name) !== null;
  return (
    <span aria-hidden="true" className={`inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md border bg-secondary px-1 text-[10px] font-semibold leading-none ${className}`}>
      {logo ? <VendorLogo name={name} className="size-3.5" /> : badge}
    </span>
  );
}
