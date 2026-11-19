# Operator admin app

Internal tools for the platform operator, kept apart from the customer dashboard (`dashboard/`): it has its own folder, port (3100), build and sign-in session, and nothing in it ships to customers.

- **Catalog** (`/catalog`): providers, offers (one row per model and provider, with failover order and prices), models, aliases, and the change history with undo.
- **Pricing** (`/pricing`): platform markup and fees, per-organization overrides, credit adjustments, model quality scores, and "Check models" (compares our catalog with what each provider really lists).

## Sign-in
Operator accounts are ordinary sign-in users listed in `public.platform_admins`; they need no organization.
`scripts/operator.sh add <email>` creates the user if needed and makes it an operator, `list` shows them, `remove <email>` takes the role away.
The session cookie is named `sb-admin`, so signing in here never signs in the customer app (and the reverse), even though both run on `localhost`.
The real security is in the database: every `platform_*` function checks `is_platform_admin()` as the signed-in user and answers 42501 to anyone else. The app uses the publishable key only, never the service key.
In production run it on its own host name, ideally behind a VPN or an IP allow-list.

## Run and test
- `scripts/dev-up.sh` starts everything, the operator app on http://localhost:3100.
- `make admin-test` (typecheck + unit tests), `make admin-e2e` (builds, then Playwright; needs the dev stack for the customer app on :3000 and the gateway on :8086).
- Env: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `GATEWAY_URL` (see `.env.example`).

## Copied code
The UI building blocks (`src/components/ui/*`, `form`, `dialog`, `notice`, `page-header`, theme files, `lib/utils`) are copies of the ones in `dashboard/src`, so the two apps build independently. If you change one of those in a way you want in both, change both.
