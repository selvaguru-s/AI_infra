import { Skeleton } from "@/components/ui/skeleton";

// Shown while a page's data loads, so navigation feels instant instead of freezing on the old page.
export default function Loading() {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6" role="status" aria-label="Loading">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (<Skeleton key={i} className="h-28" />))}
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}
