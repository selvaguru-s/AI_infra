-- Module 3.14a test: the cascade setting of an agent (shape, roles, isolation). One transaction, rolled back.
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
create function pg_temp.denied(q text, msg text, state text default '23514') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000033e0a1', 'cc-owner@t.test'), ('00000000-0000-0000-0000-00000033e0b1', 'cc-other@t.test'),
  ('00000000-0000-0000-0000-00000033e0a2', 'cc-analyst@t.test'), ('00000000-0000-0000-0000-00000033e0a3', 'cc-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-00000033e0a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-00000033e0b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-00000033e0a2', '00000000-0000-0000-0000-00000033e0a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-00000033e0a2', 'analyst'), (:'org', '00000000-0000-0000-0000-00000033e0a3', 'developer');

-- a developer sets and changes a cascade; an agent without one has {}
select pg_temp.as_user('00000000-0000-0000-0000-00000033e0a3');
insert into public.model_profiles (org_id, name, mode, fixed_model) values (:'org', 'plain', 'specific', 'gpt-5') returning id as plain \gset
select pg_temp.check((select cascade = '{}'::jsonb from public.model_profiles where id = :'plain'), 'the default is no cascade ({})');
insert into public.model_profiles (org_id, name, mode, fixed_model, cascade) values (:'org', 'cas', 'specific', 'gpt-5', '{"model":"gpt-5-nano"}') returning id as cas \gset
select pg_temp.check((select cascade ->> 'model' = 'gpt-5-nano' from public.model_profiles where id = :'cas'), 'a developer sets the cheap model');
update public.model_profiles set cascade = '{"model":"gpt-5-mini","checks":["json","empty","refusal"]}' where id = :'cas';
select pg_temp.check((select jsonb_array_length(cascade -> 'checks') = 3 from public.model_profiles where id = :'cas'), 'all three checks can be listed');
update public.model_profiles set cascade = '{}' where id = :'cas';
select pg_temp.check((select cascade = '{}'::jsonb from public.model_profiles where id = :'cas'), 'a cascade can be switched off');

-- the shape is enforced by the database
select pg_temp.denied($q$update public.model_profiles set cascade = '{"model":"x","checks":["bogus"]}' where id = '$q$ || :'cas' || $q$'$q$, 'an unknown check is refused');
select pg_temp.denied($q$update public.model_profiles set cascade = '{"checks":["json"]}' where id = '$q$ || :'cas' || $q$'$q$, 'checks without a model are refused');
select pg_temp.denied($q$update public.model_profiles set cascade = '{"model":"x","extra":1}' where id = '$q$ || :'cas' || $q$'$q$, 'an unknown key is refused');
select pg_temp.denied($q$update public.model_profiles set cascade = '[1]' where id = '$q$ || :'cas' || $q$'$q$, 'an array is refused');
select pg_temp.denied($q$update public.model_profiles set cascade = '{"model":"BAD NAME"}' where id = '$q$ || :'cas' || $q$'$q$, 'an invalid model name is refused');
select pg_temp.denied($q$update public.model_profiles set cascade = '{"model":"x","checks":"json"}' where id = '$q$ || :'cas' || $q$'$q$, 'checks must be an array');
select pg_temp.denied($q$update public.model_profiles set cascade = null where id = '$q$ || :'cas' || $q$'$q$, 'null is refused', '23502');
update public.model_profiles set cascade = '{"model":"gpt-5-nano"}' where id = :'cas';

-- an analyst reads it but cannot change it; another organization sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-00000033e0a2');
select pg_temp.check((select cascade ->> 'model' = 'gpt-5-nano' from public.model_profiles where id = :'cas'), 'an analyst can read the cascade');
update public.model_profiles set cascade = '{"model":"evil"}' where id = :'cas';
select pg_temp.check((select cascade ->> 'model' = 'gpt-5-nano' from public.model_profiles where id = :'cas'), 'an analyst cannot change it');
select pg_temp.as_user('00000000-0000-0000-0000-00000033e0b1');
select pg_temp.check((select count(*) = 0 from public.model_profiles where id = :'cas'), 'another organization cannot see the agent or its cascade');
update public.model_profiles set cascade = '{"model":"evil"}' where id = :'cas';
reset role;
select pg_temp.check((select cascade ->> 'model' = 'gpt-5-nano' from public.model_profiles where id = :'cas'), 'another organization cannot change it');

-- the audit trail still records the change
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'model_%') >= 3, 'changes to the agent are audited');
do $$ begin raise notice 'AGENT CASCADE 3.14A TESTS PASSED'; end $$;
rollback;
