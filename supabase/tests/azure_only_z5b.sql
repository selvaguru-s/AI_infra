-- Module Z5b test: provider credentials are Azure only, the region column is gone, RLS still holds. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.reset() returns void language plpgsql as $$ begin execute 'reset role'; end $$;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;
create function pg_temp.denied(q text, msg text, state text default '42501') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b5a01', 'owner-z5b@t.test'), ('00000000-0000-0000-0000-0000000b5a02', 'other-z5b@t.test');
select org_id as org_a from public.org_members where user_id = '00000000-0000-0000-0000-0000000b5a01' \gset
select org_id as org_b from public.org_members where user_id = '00000000-0000-0000-0000-0000000b5a02' \gset

-- ================= the schema
select pg_temp.check(not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'provider_credentials' and column_name = 'region'), 'provider_credentials has no region column');
select pg_temp.check(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private') and p.proname in ('create_provider_credential', 'get_provider_credentials') and pg_get_function_arguments(p.oid) ilike '%region%'), 'no credential function takes a region');
select pg_temp.check(not exists (select 1 from public.provider_credentials c where c.revoked_at is null and not exists (select 1 from public.providers p where p.id = c.provider and p.adapter = 'azure')), 'no active credential belongs to a non-Azure provider');

-- ================= only Azure providers (owner of a fresh org)
select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a01');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''openai'', null, ''sk-abcdefgh12345'', ''https://r.openai.azure.com'')', :'org_a'), 'a removed provider is rejected by the function', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''sk-abcdefgh12345'', null)', :'org_a'), 'Bedrock is rejected', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'')', :'org_a'), 'an Azure key still needs its endpoint', '22023');
select id as c1 from public.create_provider_credential(:'org_a', 'azure-openai', 'azure', 'azurekey12345678', 'https://r.services.ai.azure.com') \gset
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a' and provider = 'azure-openai' and revoked_at is null) = 1, 'an Azure credential can be saved (Foundry endpoint)');
select pg_temp.reset();

-- ================= the table itself refuses a non-Azure active row, even for the table owner
select pg_temp.denied(format('insert into public.provider_credentials (org_id, provider, label, secret_id, key_hint) values (%L, ''openai'', ''x'', gen_random_uuid(), ''x'')', :'org_a'), 'an active non-Azure row is refused by the trigger', '22023');
select pg_temp.denied(format('insert into public.provider_credentials (org_id, provider, label, secret_id, key_hint) values (%L, ''no-such-provider'', ''x'', gen_random_uuid(), ''x'')', :'org_a'), 'an unknown provider is refused too', '22023');
select pg_temp.denied(format('insert into public.provider_credentials (org_id, provider, label, key_hint, revoked_at) values (%L, ''no-such-provider'', ''x'', ''x'', now())', :'org_a'), 'even a revoked row must name a real provider (foreign key)', '23503');
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a') = 1, 'nothing else was stored');

-- ================= RLS still holds
select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a02');
select pg_temp.check((select count(*) from public.provider_credentials) = 0, 'another org cannot see the credential');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://r.openai.azure.com'')', :'org_a'), 'another org cannot create one in this org');
select pg_temp.denied(format('select public.revoke_provider_credential(%L)', :'c1'), 'another org cannot revoke it');
select pg_temp.denied(format('select * from public.get_provider_credentials(%L, ''azure-openai'')', :'org_a'), 'tenants cannot read the decrypted key');
select pg_temp.reset();

do $$ begin raise notice 'AZURE ONLY Z5B TESTS PASSED'; end $$;
rollback;
\echo AZURE ONLY Z5B TESTS PASSED
