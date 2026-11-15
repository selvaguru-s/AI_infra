#!/usr/bin/env bash
# Creates (or reuses) a dev user/org/project in the CONFIGURED Supabase DB and prints a NEW API key.
# This writes real rows (dev@gateway.local, org, project "dev", api key). Use a dev/test project.
#   export KEY=$(scripts/dev-key.sh)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
: "${SUPABASE_DB_URL:?}"
psql "$SUPABASE_DB_URL" -At -q -v ON_ERROR_STOP=1 <<'SQL'
begin;
\o /dev/null
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000d3e01', 'dev@gateway.local') on conflict do nothing;
select org_id as dev_org from public.org_members where user_id = '00000000-0000-0000-0000-0000000d3e01' limit 1 \gset
insert into public.projects (org_id, name) select :'dev_org', 'dev' where not exists (select 1 from public.projects where org_id = :'dev_org' and name = 'dev');
select id as dev_proj from public.projects where org_id = :'dev_org' and name = 'dev' \gset
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-0000000d3e01","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000d3e01', true);
set local role authenticated;
select secret as dev_secret from public.create_api_key(:'dev_org', :'dev_proj', 'dev-' || to_char(now(), 'MMDD-HH24MISS')) \gset
\o
select :'dev_secret';
commit;
SQL
