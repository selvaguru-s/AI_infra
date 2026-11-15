import { SiteFooter, SiteHeader } from "@/components/site-header";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic"; // always live

// PUBLIC status page: same top navigation as the models catalog.
export default async function StatusLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader signedIn={!!data?.claims?.sub} />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6 sm:py-10">{children}</main>
      <SiteFooter />
    </div>
  );
}
