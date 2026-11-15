#!/usr/bin/env bash
# Usage: scripts/test-rls.sh            run role tests + generic cross-tenant suite
#        scripts/test-rls.sh --selftest deliberately break RLS; the suite MUST fail each time
# Every SQL runs in a transaction that is rolled back (nothing persists), but it does hit SUPABASE_DB_URL.
set -uo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
: "${SUPABASE_DB_URL:?SUPABASE_DB_URL not set}"

generic() { # $1 = optional mutation SQL
  { echo '\set ON_ERROR_STOP on'; cat supabase/tests/generic/00_setup.sql supabase/tests/fixtures/*.sql
    echo "$1"; cat supabase/tests/generic/90_checks.sql; echo 'rollback;'; } | psql "$SUPABASE_DB_URL" -q 2>&1
}

if [ "${1:-}" = "--selftest" ]; then
  rc=0
  while IFS='|' read -r name sql; do
    out=$(generic "$sql"); st=$?
    if [ $st -ne 0 ] && grep -q "RLS CHECK FAILED" <<<"$out"; then echo "ok: suite catches: $name"
    else echo "FAIL: suite did NOT catch: $name"; rc=1; fi
  done <<'MUT'
open select policy on projects|create policy broken on public.projects for select to authenticated using (true);
RLS disabled on projects|alter table public.projects disable row level security;
anon granted read on projects|grant select on public.projects to anon; create policy broken on public.projects for select to anon using (true);
update policy without WITH CHECK|drop policy projects_update on public.projects; create policy projects_update on public.projects for update to authenticated using (true);
user_metadata trusted in policy|create policy broken on public.projects for select to authenticated using ((auth.jwt() -> 'user_metadata' ->> 'org_id')::uuid = org_id);
security definer fn in public|create function public.leak() returns int language sql security definer as 'select 1';
view without security_invoker|create view public.v_leak as select * from public.projects;
MUT
  exit $rc
fi

fail=0
for f in supabase/tests/*.sql; do   # module tests: each runs in a rolled-back transaction
  out=$(psql "$SUPABASE_DB_URL" -q -f "$f" 2>&1) || fail=1
  echo "$f: $(grep -E 'FAIL|ERROR|PASSED' <<<"$out" | tr '\n' ' ')"
done
out=$(generic ""); [ $? -ne 0 ] && fail=1
grep -E "FAILED|^  - |ERROR|passed" <<<"$out"
[ $fail -eq 0 ] && echo "ALL RLS SUITES PASSED" || { echo "RLS SUITES FAILED"; exit 1; }
