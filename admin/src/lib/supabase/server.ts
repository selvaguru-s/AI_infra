import { createServerClient } from "@supabase/ssr";
import { cookieOptions } from "@/lib/supabase/cookie";
import { cookies } from "next/headers";

/** Supabase client for Server Components / Actions: runs AS THE SIGNED-IN USER, so RLS applies to every query. */
export async function createClient() {
  const store = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookieOptions,
      cookies: {
        getAll: () => store.getAll(),
        setAll(list) {
          try {
            list.forEach(({ name, value, options }) => store.set(name, value, options));
          } catch {
            // called from a Server Component: the middleware refreshes the session instead
          }
        },
      },
    },
  );
}
