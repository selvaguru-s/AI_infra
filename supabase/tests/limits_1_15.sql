-- Module 1.15 test: per-key limit settings are validated when saved. One transaction, rolled back.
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
create function pg_temp.denied(q text, msg text, state text default '23514') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a1@t.test');
select org_id as org_a from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1' \gset
insert into public.projects (org_id, name) values (:'org_a', 'pa');
select id as proj_a from public.projects where org_id = :'org_a' \gset

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
-- valid settings are accepted
select id as k1 from public.create_api_key(:'org_a', :'proj_a', 'limits', 'live',
  '{"rpm":60,"tpm":100000,"allowed_models":["gpt-5","claude-*","org/my-model-v1"],"ip_allowlist":["203.0.113.9","10.0.0.0/8","2001:db8::/32"]}') \gset
select pg_temp.check((select ip_allowlist = array['203.0.113.9','10.0.0.0/8','2001:db8::/32'] and rpm = 60 and tpm = 100000 and allowed_models = array['gpt-5','claude-*','org/my-model-v1'] from public.api_keys where id = :'k1'), 'valid limits are saved');
select pg_temp.check((select count(*) from public.create_api_key(:'org_a', :'proj_a', 'plain', 'live')) = 1, 'a key without limits is fine (null lists)');
select pg_temp.check((select count(*) from public.create_api_key(:'org_a', :'proj_a', 'all', 'live', '{"allowed_models":["*"],"ip_allowlist":[]}')) = 1, 'the wildcard and an empty IP list are fine');

-- invalid IP entries are rejected on create and on update
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''bad'', ''live'', ''{"ip_allowlist":["not-an-ip"]}'')', :'org_a', :'proj_a'), 'garbage IP rejected on create');
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''bad'', ''live'', ''{"ip_allowlist":["10.0.0.0/33"]}'')', :'org_a', :'proj_a'), 'impossible prefix length rejected');
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''bad'', ''live'', ''{"ip_allowlist":["203.0.113.9","999.1.1.1"]}'')', :'org_a', :'proj_a'), 'one bad entry rejects the whole list');
select pg_temp.denied(format('update public.api_keys set ip_allowlist = array[''hello''] where id = %L', :'k1'), 'garbage IP rejected on update');
update public.api_keys set ip_allowlist = array['198.51.100.0/24'] where id = :'k1';
select pg_temp.check((select ip_allowlist = array['198.51.100.0/24'] from public.api_keys where id = :'k1'), 'valid update accepted');
update public.api_keys set ip_allowlist = null where id = :'k1';
select pg_temp.check((select ip_allowlist is null from public.api_keys where id = :'k1'), 'clearing the list is allowed');
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''many'', ''live'', %L)', :'org_a', :'proj_a',
  json_build_object('ip_allowlist', (select json_agg('10.0.' || (i / 250) || '.' || (i % 250)) from generate_series(1, 101) i))::text), 'more than 100 IP entries rejected');

-- model allowlist entries
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''bad'', ''live'', ''{"allowed_models":["Has Space"]}'')', :'org_a', :'proj_a'), 'model names with spaces/uppercase rejected');
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''bad'', ''live'', ''{"allowed_models":[""]}'')', :'org_a', :'proj_a'), 'empty model entry rejected');
select pg_temp.denied(format('update public.api_keys set allowed_models = array[''gpt-5'', ''bad name''] where id = %L', :'k1'), 'bad entry rejected on update');
select pg_temp.denied(format('select * from public.create_api_key(%L, %L, ''bad'', ''live'', ''{"rpm":0}'')', :'org_a', :'proj_a'), 'rpm must be positive');
select pg_temp.denied(format('update public.api_keys set tpm = -5 where id = %L', :'k1'), 'tpm must be positive');
select pg_temp.reset();
rollback;
\echo LIMITS 1.15 TESTS PASSED
