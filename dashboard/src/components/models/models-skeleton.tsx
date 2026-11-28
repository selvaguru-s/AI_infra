// Shown while the server builds the list (the page is force-dynamic: prices depend on who is looking). Shimmer placeholders in the shape of the page, so
// nothing jumps when the real content arrives. It is used in a Suspense boundary on the LIST page only: a loading.tsx for the whole /models segment would
// also stream the detail page, and an unknown model could then no longer answer HTTP 404 (the status is sent before notFound() runs).
export function ModelsSkeleton() {
  return (
    <div role="status" aria-busy="true" className="flex flex-col gap-8">
      <span className="sr-only">Loading the models…</span>
      <div aria-hidden className="flex flex-col gap-3 pt-2">
        <div className="pilot-shimmer h-12 w-56" />
        <div className="pilot-shimmer h-5 w-full max-w-2xl" />
      </div>
      <div aria-hidden className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => <div key={i} className="pilot-shimmer h-[5.25rem]" />)}
      </div>
      <div aria-hidden className="grid gap-6 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-8">
        <div className="pilot-shimmer hidden h-[28rem] lg:block" />
        <div className="flex flex-col gap-3">
          {Array.from({ length: 8 }, (_, i) => <div key={i} className="pilot-shimmer h-14" />)}
        </div>
      </div>
    </div>
  );
}
