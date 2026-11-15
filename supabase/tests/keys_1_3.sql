-- Module 1.3 test: API keys + audit log. One transaction, rolled back.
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
 ('00000000-0000-0000-0000-0000000000a2','a2@t.test'),('00000000-0000-0000-0000-0000000000a3','a3@t.test'),
 ('00000000-0000-0000-0000-0000000000a4','a4@t.test'),('00000000-0000-0000-0000-0000000000a5','a5@t.test');
select org_id as org_a from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1' \gset
select org_id as org_b from public.org_members where user_id='00000000-0000-0000-0000-0000000000b1' \gset
-- their personal orgs go too: an org may never be left without an owner (private.keep_one_owner)
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000a2','00000000-0000-0000-0000-0000000000a3','00000000-0000-0000-0000-0000000000a4','00000000-0000-0000-0000-0000000000a5'));
delete from public.org_members where user_id in ('00000000-0000-0000-0000-0000000000a2','00000000-0000-0000-0000-0000000000a3','00000000-0000-0000-0000-0000000000a4','00000000-0000-0000-0000-0000000000a5');
insert into public.org_members values (:'org_a','00000000-0000-0000-0000-0000000000a2','developer'),
  (:'org_a','00000000-0000-0000-0000-0000000000a3','admin'),(:'org_a','00000000-0000-0000-0000-0000000000a4','billing'),
  (:'org_a','00000000-0000-0000-0000-0000000000a5','analyst');
insert into public.projects (org_id,name) values (:'org_a','pa'),(:'org_b','pb');
select id as proj_a from public.projects where org_id=:'org_a' \gset
select id as proj_b from public.projects where org_id=:'org_b' \gset

-- 1. owner creates a key; secret returned once
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select id as k1, secret as s1, prefix as p1 from public.create_api_key(:'org_a', :'proj_a', 'main', 'live', '{"rpm":60,"allowed_models":["gpt-5"],"default_tags":{"team":"x"}}') \gset
select pg_temp.check(:'s1' like 'gw_live\_%' and length(:'s1') = 8 + 48, 'secret has gw_live_ format and 192-bit body');
select pg_temp.check(:'p1' = substr(:'s1', 1, 12), 'prefix is first 12 chars of secret');
select pg_temp.reset();
select pg_temp.check((select secret_hash = encode(extensions.digest(:'s1', 'sha256'), 'hex') from public.api_keys where id = :'k1'), 'DB stores SHA-256 hash of secret');
select pg_temp.check(not exists (select 1 from public.api_keys a where to_jsonb(a)::text like '%' || :'s1' || '%'), 'plaintext secret is not stored anywhere in the row');
select pg_temp.check(not exists (select 1 from public.audit_log l where l::text like '%' || :'s1' || '%'), 'plaintext secret is not in audit log');
select pg_temp.check((select rpm = 60 and allowed_models = array['gpt-5'] and default_tags = '{"team":"x"}' and created_by = '00000000-0000-0000-0000-0000000000a1' from public.api_keys where id = :'k1'), 'settings and created_by saved');

-- 2. what a member can and cannot do directly
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.check((select count(*) from public.api_keys where id = :'k1') = 1, 'owner can read key metadata');
select pg_temp.denied('select secret_hash from public.api_keys', 'secret_hash column is unreadable');
select pg_temp.denied('select * from public.api_keys', 'select * is denied (secret_hash column)');
select pg_temp.denied('insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (''' || :'org_a' || ''',''' || :'proj_a' || ''',''x'',''gw_live_0000'',''' || repeat('0', 64) || ''')', 'direct INSERT denied (must use create_api_key)');
select pg_temp.denied('update public.api_keys set revoked_at = null', 'revoked_at not writable directly');
select pg_temp.denied('update public.api_keys set org_id = org_id', 'org_id not writable');
select pg_temp.denied('update public.api_keys set secret_hash = repeat(''0'', 64)', 'secret_hash not writable');
select pg_temp.denied('delete from public.api_keys', 'DELETE denied (revoke instead)');
update public.api_keys set name = 'main-renamed', rpm = 120 where id = :'k1';
select pg_temp.check((select name = 'main-renamed' and rpm = 120 from public.api_keys where id = :'k1'), 'owner can edit settings');
select pg_temp.reset();

-- 3. role matrix
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a5');  -- analyst
select pg_temp.check((select count(*) from public.api_keys) = 0, 'analyst cannot see keys');
select pg_temp.denied(format('select * from public.create_api_key(%L,%L,%L)', :'org_a', :'proj_a', 'nope'), 'analyst cannot create');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a4');  -- billing
select pg_temp.check((select count(*) from public.api_keys) = 0, 'billing cannot see keys');
select pg_temp.denied(format('select * from public.create_api_key(%L,%L,%L)', :'org_a', :'proj_a', 'nope'), 'billing cannot create');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');  -- developer
select pg_temp.check((select count(*) from public.create_api_key(:'org_a', :'proj_a', 'dev-key')) = 1, 'developer can create');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');  -- admin
select pg_temp.check((select count(*) from public.create_api_key(:'org_a', :'proj_a', 'admin-key', 'test')) = 1, 'admin can create');
select pg_temp.reset();

-- 4. cross-tenant
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.check((select count(*) from public.api_keys where org_id = :'org_a') = 0, 'B cannot see A keys');
select pg_temp.denied(format('select * from public.create_api_key(%L,%L,%L)', :'org_a', :'proj_a', 'evil'), 'B cannot create key in org A');
select pg_temp.denied(format('select * from public.create_api_key(%L,%L,%L)', :'org_b', :'proj_a', 'evil'), 'cannot attach key to another org''s project');
select pg_temp.denied(format('select * from public.rotate_api_key(%L)', :'k1'), 'B cannot rotate A key');
select pg_temp.denied(format('select public.revoke_api_key(%L)', :'k1'), 'B cannot revoke A key');
select pg_temp.reset();
set local role anon;
select pg_temp.denied(format('select * from public.create_api_key(%L,%L,%L)', :'org_a', :'proj_a', 'anon'), 'anon cannot call create_api_key');
select pg_temp.reset();

-- 5. rotation with overlap
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select id as k2, secret as s2 from public.rotate_api_key(:'k1', interval '2 hours') \gset
select pg_temp.reset();
select pg_temp.check(:'s2' <> :'s1' and (select secret_hash from public.api_keys where id = :'k2') <> (select secret_hash from public.api_keys where id = :'k1'), 'rotation issues a new secret');
select pg_temp.check((select replaced_by = :'k2' and revoked_at is null and expires_at between now() + interval '119 minutes' and now() + interval '121 minutes' from public.api_keys where id = :'k1'), 'old key stays valid for the overlap window then expires');
select pg_temp.check((select expires_at is null and name = 'main-renamed' and rpm = 120 and allowed_models = array['gpt-5'] from public.api_keys where id = :'k2'), 'new key inherits settings');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.denied(format('select * from public.rotate_api_key(%L)', :'k1'), 'cannot rotate an already-rotated key', 'P0001');
select pg_temp.denied(format('select * from public.rotate_api_key(%L, interval ''8 days'')', :'k2'), 'overlap over 7 days rejected', 'P0001');

-- 6. revoke
select public.revoke_api_key(:'k2');
select pg_temp.reset();
select pg_temp.check((select revoked_at is not null from public.api_keys where id = :'k2'), 'revoke sets revoked_at');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select public.revoke_api_key(:'k2');   -- idempotent
select pg_temp.denied(format('select * from public.rotate_api_key(%L)', :'k2'), 'cannot rotate a revoked key', 'P0001');
update public.api_keys set name = 'zombie' where id = :'k2';
select pg_temp.reset();
select pg_temp.check((select name <> 'zombie' from public.api_keys where id = :'k2'), 'revoked key cannot be edited');

-- 7. audit log
select pg_temp.check((select count(*) = 1 from public.audit_log where action = 'api_key.create' and target_id = :'k1' and actor = '00000000-0000-0000-0000-0000000000a1'), 'audit: create (with actor)');
select pg_temp.check((select count(*) = 1 from public.audit_log where action = 'api_key.rotate' and target_id = :'k1'), 'audit: rotate');
select pg_temp.check((select count(*) = 1 from public.audit_log where action = 'api_key.revoke' and target_id = :'k2'), 'audit: revoke (once, even when repeated)');
select pg_temp.check((select count(*) >= 1 from public.audit_log where action = 'api_key.update' and target_id = :'k1' and metadata -> 'columns_changed' ? 'rpm'), 'audit: settings edit lists changed columns');
select pg_temp.check((select count(*) >= 1 from public.audit_log where action like 'projects.%' and org_id = :'org_a'), 'audit: project changes recorded');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.check((select count(*) > 0 and bool_and(org_id = :'org_a') from public.audit_log), 'owner reads only own org audit log');
select pg_temp.denied('insert into public.audit_log (org_id, action, target_type) values (''' || :'org_a' || ''', ''forged'', ''x'')', 'users cannot forge audit rows');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');
select pg_temp.check((select count(*) from public.audit_log) = 0, 'developer cannot read audit log');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org_a') = 0, 'B cannot read A audit log');
select pg_temp.reset();
select pg_temp.denied('update public.audit_log set action = ''x''', 'audit_log is append-only (update)', 'P0001');
select pg_temp.denied('delete from public.audit_log', 'audit_log is append-only (delete)', 'P0001');
rollback;
\echo KEYS 1.3 TESTS PASSED
