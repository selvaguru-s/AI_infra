-- Phase 4 G18 test: the grey-zone judge settings. Who may change them, validation, the effective policy flag (what the gateway reads), audit. One transaction, rolled back.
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
create function pg_temp.merge(o text, p text) returns jsonb language sql as $$ select private.merge_security_policy(o::jsonb, p::jsonb) $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b8a01', 'sj-owner@t.test'), ('00000000-0000-0000-0000-0000000b8a02', 'sj-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b8a03', 'sj-dev@t.test'), ('00000000-0000-0000-0000-0000000b8a04', 'sj-analyst@t.test'), ('00000000-0000-0000-0000-0000000b8a05', 'sj-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b8a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b8a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b8a02', '00000000-0000-0000-0000-0000000b8a03', '00000000-0000-0000-0000-0000000b8a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b8a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b8a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b8a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'sj-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'sj-other-proj') returning id as oproj \gset

-- ---- who may set it
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a01');
select public.set_security_judge(:'org', true, 2.5, 'gpt-5-mini');
select pg_temp.reset();
select pg_temp.check((select enabled and daily_budget_usd = 2.5 and model = 'gpt-5-mini' and updated_by = '00000000-0000-0000-0000-0000000b8a01' from public.security_judge_settings where org_id = :'org'), 'the owner switched it on with a budget and a model (who is kept)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a02');
select public.set_security_judge(:'org', true, 5, '  ');
select pg_temp.reset();
select pg_temp.check((select daily_budget_usd = 5 and model = '' from public.security_judge_settings where org_id = :'org'), 'an admin can change it; a blank model means the default');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a03');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'org' || $q$', true, 5, '')$q$, 'a developer cannot change it');
select pg_temp.check((select count(*) from public.security_judge_settings) = 0, 'a developer cannot read it either');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a04');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'org' || $q$', true, 5, '')$q$, 'an analyst cannot change it');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a05');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'org' || $q$', true, 5, '')$q$, 'another org''s owner cannot');
select pg_temp.check((select count(*) from public.security_judge_settings where org_id = :'org') = 0, 'and cannot read it');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'other' || $q$', true, 0, '')$q$, 'a budget of zero is refused with a clear error', '22023');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'other' || $q$', true, 1001, '')$q$, 'a budget above $1,000 is refused', '22023');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'other' || $q$', true, null, '')$q$, 'no budget is refused', '22023');
select pg_temp.denied($q$select public.set_security_judge('$q$ || :'other' || $q$', true, 1, 'Not A Model!')$q$, 'a bad model name is refused', '22023');
select pg_temp.denied($q$insert into public.security_judge_settings (org_id, enabled) values ('$q$ || :'other' || $q$', true)$q$, 'no direct writes');
select pg_temp.denied($q$update public.security_judge_settings set enabled = false$q$, 'no direct updates');
select pg_temp.reset();
set local role anon;
select pg_temp.denied($q$select * from public.security_judge_settings$q$, 'anonymous callers cannot read it');
reset role;

-- ---- the effective policy: the flag only appears with a policy and when it is on
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'proj') is null, 'switched on but no guardrail at all: no policy, so nothing for the gateway to do');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"injection":{"mode":"flag"}}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy = '{"v":1,"guardrails":{"injection":{"mode":"flag","fail":"open","stage":"in"}},"judge":true}'::jsonb from public.projects p where p.id = :'proj'), 'with a guardrail the policy carries "judge": true');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a01');
select public.set_security_judge(:'org', false, 5, '');
select pg_temp.reset();
select pg_temp.check((select not (p.effective_security_policy ? 'judge') from public.projects p where p.id = :'proj'), 'switched off: the flag is gone');
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'injection' ->> 'mode' = 'flag' from public.projects p where p.id = :'proj'), 'and the policy is otherwise untouched');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a01');
select public.set_security_judge(:'org', true, 5, '');
select public.save_output_schema(:'proj', true, '{"type":"object"}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy ? 'judge' and p.effective_security_policy ? 'schema' and p.effective_security_policy ? 'guardrails' from public.projects p where p.id = :'proj'), 'it sits beside the schema, rules and routing of the earlier modules');
set local role service_role;
select pg_temp.check((select p.effective_security_policy ->> 'judge' = 'true' from public.projects p where p.id = :'proj'), 'the gateway (service role) can read it');
select pg_temp.check((select enabled from public.security_judge_settings where org_id = :'org'), 'and the worker can read the settings');
reset role;

-- ---- audit
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'security_judge_settings.%') >= 3 and (select bool_and(actor is not null) from public.audit_log where org_id = :'org' and action like 'security_judge_settings.%'), 'changes are in the audit log, with the person');

delete from public.orgs where id = :'org';
select pg_temp.check((select count(*) from public.security_judge_settings where org_id = :'org') = 0, 'deleting the org removes it');
do $$ begin raise notice 'SECURITY JUDGE G18 TESTS PASSED'; end $$;
rollback;
