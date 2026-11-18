import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

// Public paths: the login page and the OAuth/email-confirmation callback.
const PUBLIC = ["/login", "/auth/", "/status", "/models", "/docs"];

export async function middleware(request: NextRequest) {
  let response = NextResponse.next({ request });
  const supabase = createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(list) {
        list.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  // getClaims() verifies the token's signature and expiry (against the project's public signing keys, cached) and refreshes an
  // expired session; unlike getSession() it never just trusts the cookie, and unlike getUser() it needs no network round trip
  // when the project uses asymmetric signing keys (a revoked session therefore stays valid until its token expires, <= 1 h).
  const { data: auth } = await supabase.auth.getClaims();
  const data = { user: auth?.claims?.sub ? { id: auth.claims.sub } : null };
  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC.some((p) => path === p || path.startsWith(p));
  if (!data.user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  if (data.user && path === "/login") {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
