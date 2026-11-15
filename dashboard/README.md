# Dashboard

Next.js 15 (App Router) + HeroUI v3 (Tailwind 4) + Supabase Auth. Every query runs as the signed-in user, so the
database's RLS is what enforces access; `src/lib/roles.ts` only decides what the UI shows.

    cp .env.example .env.local     # NEXT_PUBLIC_SUPABASE_URL + the PUBLISHABLE key only (never the secret key)
    npm install && npm run dev     # http://localhost:3000

Tests: `make dashboard-test` (types + unit) and `make dashboard-e2e` (real Chrome against the Supabase in `.env`).

## One-time Supabase setup (dashboard settings, not code)
- Authentication -> URL configuration: Site URL = your dashboard URL; add `<dashboard URL>/auth/callback` to Redirect URLs.
- Authentication -> Providers: enable Google and/or GitHub (client id/secret from each provider) for the OAuth buttons.
- Authentication -> Email: confirmation emails are what sign-up users receive; configure a real SMTP provider before launch
  (the built-in sender is heavily rate limited).
