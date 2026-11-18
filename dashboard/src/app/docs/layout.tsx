import { DocsNav } from "@/components/docs/docs-nav";
import { SiteFooter, SiteHeader } from "@/components/site-header";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic"; // the header shows whether you are signed in

// PUBLIC documentation: no sign-in needed (src/middleware.ts lists /docs). Same top navigation as the Models and Status pages.
export default async function DocsLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader signedIn={!!data?.claims?.sub} />
      <main className="mx-auto grid w-full max-w-7xl flex-1 gap-8 px-4 py-8 sm:px-6 sm:py-10 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <DocsNav />
        <div className="min-w-0">{children}</div>
      </main>
      <SiteFooter />
    </div>
  );
}
