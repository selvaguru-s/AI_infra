-- Module 3.1a test: system keys (playground / eval / monitor). One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000031a1', 'sk-owner@t.test'), ('00000000-0000-0000-0000-0000000031b1', 'sk-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000031a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000031b1' \gset
insert into public.projects (org_id, name) values (:'org', 'sk-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'sk-other-proj') returning id as other_proj \gset

-- the service role (the gateway / eval worker) creates the eval key
set local role service_role;
select public.system_key_ensure(:'org', :'proj', 'eval', repeat('a', 64), 'gw_test_aaaa') as eval_id \gset
reset role;
select pg_temp.check((select system_purpose = 'eval' and name = 'Eval' and environment = 'test' and default_tags = '{"source":"eval"}'::jsonb
                        from public.api_keys where id = :'eval_id'), 'eval key created, marked as a system key');

set local role service_role;
select pg_temp.check(public.system_key_ensure(:'org', :'proj', 'eval', repeat('a', 64), 'gw_test_aaaa') = :'eval_id', 'same derivation: same key (idempotent)');
reset role;
update public.api_keys set revoked_at = now() where id = :'eval_id';
set local role service_role;
select pg_temp.check(public.system_key_ensure(:'org', :'proj', 'eval', repeat('a', 64), 'gw_test_aaaa') = :'eval_id', 'a revoked system key is re-activated');
select pg_temp.check(public.system_key_ensure(:'org', :'proj', 'eval', repeat('b', 64), 'gw_test_bbbb') = :'eval_id', 'new derivation (rotated service key): same row');
reset role;
select pg_temp.check((select secret_hash = repeat('b', 64) and revoked_at is null from public.api_keys where id = :'eval_id'), 'the row moved to the new hash and is active');
select pg_temp.check((select count(*) = 1 from public.api_keys where project_id = :'proj' and system_purpose = 'eval'), 'one eval key per project');

set local role service_role;
select public.system_key_ensure(:'org', :'proj', 'monitor', repeat('c', 64), 'gw_test_cccc') as mon_id \gset
select public.playground_ensure_key(:'org', :'proj', repeat('d', 64), 'gw_test_dddd') as pg_id \gset
reset role;
select pg_temp.check(:'mon_id' <> :'eval_id' and :'pg_id' <> :'eval_id' and :'pg_id' <> :'mon_id', 'each purpose has its own key');
select pg_temp.check((select system_purpose = 'playground' and name = 'Playground' from public.api_keys where id = :'pg_id'), 'the old playground_ensure_key still works and makes a system key');

set local role service_role;
select pg_temp.denied(format($f$select public.system_key_ensure(%L, %L, 'admin', %L, 'gw_test_eeee')$f$, :'org', :'proj', repeat('e', 64)), 'unknown purposes are refused', '22023');
select pg_temp.denied(format($f$select public.system_key_ensure(%L, %L, 'eval', %L, 'gw_test_ffff')$f$, :'org', :'other_proj', repeat('f', 64)), 'a project of another org is refused', '22023');
reset role;

-- members: may read the purpose, may never call the function or set the purpose
select pg_temp.as_user('00000000-0000-0000-0000-0000000031a1');
select pg_temp.check((select system_purpose from public.api_keys where id = :'eval_id') = 'eval', 'the owner can see which keys are system keys');
select pg_temp.denied(format($f$select public.system_key_ensure(%L, %L, 'eval', %L, 'gw_test_gggg')$f$, :'org', :'proj', repeat('9', 64)), 'members cannot create system keys');
select pg_temp.denied(format($f$update public.api_keys set system_purpose = 'eval' where id = %L$f$, :'pg_id'), 'members cannot change system_purpose');
reset role;

do $$ begin raise notice 'SYSTEM KEY TESTS PASSED'; end $$;
rollback;
