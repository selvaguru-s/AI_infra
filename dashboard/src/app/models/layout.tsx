import { SiteFooter, SiteHeader } from "@/components/site-header";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic"; // prices depend on who is looking (org markup) and stats are live

// PUBLIC: no sign-in needed. Outside the (app) group on purpose, so it uses the website's top navigation, not the app sidebar.
export default async function ModelsLayout({ children }: { children: React.ReactNode }) {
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
