-- Module 1.18 test: requests log RLS. One transaction, rolled back.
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

insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-0000000000a1','a1@t.test'),('00000000-0000-0000-0000-0000000000b1','b1@t.test'),
 ('00000000-0000-0000-0000-0000000000a4','a4@t.test'),('00000000-0000-0000-0000-0000000000a5','a5@t.test');
select org_id as org_a from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1' \gset
select org_id as org_b from public.org_members where user_id='00000000-0000-0000-0000-0000000000b1' \gset
-- their personal orgs go too: an org may never be left without an owner (private.keep_one_owner)
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000a4','00000000-0000-0000-0000-0000000000a5'));
delete from public.org_members where user_id in ('00000000-0000-0000-0000-0000000000a4','00000000-0000-0000-0000-0000000000a5');
insert into public.org_members values (:'org_a','00000000-0000-0000-0000-0000000000a4','billing'),(:'org_a','00000000-0000-0000-0000-0000000000a5','analyst');

insert into public.requests (request_id, created_at, org_id, project_id, key_id, key_prefix, api, status) values
 ('req_a', now(), :'org_a', gen_random_uuid(), gen_random_uuid(), 'gw_live_aaaa', 'chat', 200),
 ('req_b', now(), :'org_b', gen_random_uuid(), gen_random_uuid(), 'gw_live_bbbb', 'chat', 200);

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.check((select count(*) from public.requests) = 1 and (select request_id from public.requests) = 'req_a', 'owner sees only their own org''s requests');
select pg_temp.denied($$insert into public.requests (request_id, created_at, org_id, project_id, key_id, key_prefix, api, status) values ('x', now(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'p', 'chat', 200)$$, 'owner cannot insert log rows');
select pg_temp.denied($$update public.requests set status = 500$$, 'owner cannot update log rows');
select pg_temp.denied($$delete from public.requests$$, 'owner cannot delete log rows');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.check((select count(*) from public.requests) = 1 and (select request_id from public.requests) = 'req_b', 'the other org sees only theirs');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a5');
select pg_temp.check((select count(*) from public.requests) = 1, 'analyst can read the log');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a4');
select pg_temp.check((select count(*) from public.requests) = 0, 'billing role cannot read the log');
select pg_temp.reset();
set local role anon;
select pg_temp.denied($$select * from public.requests$$, 'anon cannot read');
reset role;
-- every cache value the gateway logs is accepted (3.4b added 'semantic'; a refused value made the worker drop rows)
insert into public.requests (request_id, created_at, org_id, project_id, key_id, key_prefix, api, status, cache)
select 'req_cache_' || c, now(), :'org_a', gen_random_uuid(), gen_random_uuid(), 'gw_live_aaaa', 'chat', 200, c from unnest(array['hit','miss','bypass','semantic']) c;
rollback;
\echo REQUESTS 1.18 TESTS PASSED
