-- Module 3.14b-2 test: canary trials and model suggestions (roles, guards, immutability, the suggestion alert rule). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000033e2a1', 'ts-owner@t.test'), ('00000000-0000-0000-0000-00000033e2b1', 'ts-other@t.test'),
  ('00000000-0000-0000-0000-00000033e2a2', 'ts-analyst@t.test'), ('00000000-0000-0000-0000-00000033e2a3', 'ts-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-00000033e2a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-00000033e2b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-00000033e2a2', '00000000-0000-0000-0000-00000033e2a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-00000033e2a2', 'analyst'), (:'org', '00000000-0000-0000-0000-00000033e2a3', 'developer');

insert into public.projects (org_id, name) values (:'org', 'ts-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ts-other-proj') returning id as other_proj \gset
insert into public.model_rules (org_id, scope, scope_id, pattern, action, target, split_pct) values (:'org', 'project', :'proj', 'gpt-5', 'model', 'gpt-5-mini', 10) returning id as rule \gset
insert into public.model_rules (org_id, scope, pattern, action, target) values (:'other', 'org', 'gpt-5', 'model', 'gpt-5-mini') returning id as other_rule \gset
insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (:'org', :'proj', 'ts-mon', 'Judge whether the answer is correct.') returning id as mon \gset
insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (:'other', :'other_proj', 'ts-mon-o', 'Judge whether the answer is correct.') returning id as other_mon \gset

-- a developer starts a trial
select pg_temp.as_user('00000000-0000-0000-0000-00000033e2a3');
insert into public.canary_trials (org_id, project_id, rule_id, requested, current_model, candidate, canary_monitor_id, baseline_monitor_id)
  values (:'org', :'proj', :'rule', 'gpt-5', 'gpt-5', 'gpt-5-mini', :'mon', :'mon') returning id as trial \gset
select pg_temp.check((select status = 'running' and ended_at is null and split_pct = 10 from public.canary_trials where id = :'trial'), 'a trial starts running with a 10% split');
select pg_temp.denied($q$insert into public.canary_trials (org_id, project_id, requested, current_model, candidate) values ('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', 'gpt-5', 'gpt-5', 'gpt-5-nano')$q$, 'only one running trial per project and model name', '23505');
select pg_temp.denied($q$insert into public.canary_trials (org_id, project_id, requested, current_model, candidate) values ('$q$ || :'org' || $q$', '$q$ || :'other_proj' || $q$', 'gpt-4o', 'gpt-4o', 'gpt-5-nano')$q$, 'a project of another organization is refused', '23514');
select pg_temp.denied($q$insert into public.canary_trials (org_id, project_id, rule_id, requested, current_model, candidate) values ('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', '$q$ || :'other_rule' || $q$', 'gpt-4o', 'gpt-4o', 'gpt-5-nano')$q$, 'a rule of another organization is refused', '23514');
select pg_temp.denied($q$insert into public.canary_trials (org_id, project_id, canary_monitor_id, requested, current_model, candidate) values ('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', '$q$ || :'other_mon' || $q$', 'gpt-4o', 'gpt-4o', 'gpt-5-nano')$q$, 'a monitor of another organization is refused', '23514');
select pg_temp.denied($q$insert into public.canary_trials (org_id, project_id, requested, current_model, candidate) values ('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', 'gpt-4o', 'gpt-5', 'gpt-5')$q$, 'the candidate must differ from the current model');
select pg_temp.denied($q$update public.canary_trials set candidate = 'gpt-5-nano' where id = '$q$ || :'trial' || $q$'$q$, 'the models of a trial cannot be changed', '23514');
select pg_temp.denied($q$update public.canary_trials set org_id = '$q$ || :'other' || $q$' where id = '$q$ || :'trial' || $q$'$q$, 'a trial cannot be moved to another organization', '42501');
select pg_temp.denied($q$update public.canary_trials set started_at = now() - interval '9 days' where id = '$q$ || :'trial' || $q$'$q$, 'a signed-in user cannot move the start time', '23514');
select pg_temp.denied($q$update public.canary_trials set status = 'applied' where id = '$q$ || :'trial' || $q$'$q$, 'a finished trial needs an end time', '23514');
update public.canary_trials set status = 'applied', ended_at = now() where id = :'trial';
select pg_temp.check((select status = 'applied' from public.canary_trials where id = :'trial'), 'a trial can be applied');
select pg_temp.denied($q$update public.canary_trials set status = 'discarded' where id = '$q$ || :'trial' || $q$'$q$, 'a finished trial cannot be reopened or changed to another end', '23514');
select pg_temp.denied($q$delete from public.canary_trials where id = '$q$ || :'trial' || $q$'$q$, 'trials cannot be deleted by users', '42501');
insert into public.canary_trials (org_id, project_id, requested, current_model, candidate) values (:'org', :'proj', 'gpt-5', 'gpt-5', 'gpt-5-nano');
select pg_temp.check(true, 'after the first trial ended, a new one can start');

-- suggestions: users read and change only the status
reset role;
insert into public.model_suggestions (org_id, project_id, use_case, model, requested, option_model, kind, savings_usd, savings_pct, quality, current_quality, measured)
  values (:'org', :'proj', 'qa', 'gpt-5', 'gpt-5', 'gpt-5-mini', 'cheaper', 40, 0.8, 0.9, 0.92, true) returning id as sug \gset
select pg_temp.as_user('00000000-0000-0000-0000-00000033e2a3');
select pg_temp.check((select status = 'new' from public.model_suggestions where id = :'sug'), 'a suggestion starts as new');
update public.model_suggestions set status = 'dismissed' where id = :'sug';
select pg_temp.check((select status = 'dismissed' from public.model_suggestions where id = :'sug'), 'a developer can dismiss it');
select pg_temp.denied($q$update public.model_suggestions set savings_usd = 9999 where id = '$q$ || :'sug' || $q$'$q$, 'users cannot change the numbers', '42501');
select pg_temp.denied($q$update public.model_suggestions set status = 'bogus' where id = '$q$ || :'sug' || $q$'$q$, 'an unknown status is refused', '23514');
select pg_temp.denied($q$insert into public.model_suggestions (org_id, project_id, use_case, model, requested, option_model, kind, savings_usd, savings_pct, quality, current_quality, measured) values ('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', 'x', 'a', 'a', 'b', 'cheaper', 1, 0.5, 0.5, 0.5, true)$q$, 'users cannot create suggestions', '42501');
select pg_temp.denied($q$delete from public.model_suggestions where id = '$q$ || :'sug' || $q$'$q$, 'users cannot delete suggestions', '42501');

-- an analyst reads them but cannot change anything; another organization sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-00000033e2a2');
select pg_temp.check((select count(*) = 1 from public.model_suggestions where id = :'sug') and (select count(*) = 1 from public.canary_trials where id = :'trial'), 'an analyst can read suggestions and trials');
update public.model_suggestions set status = 'new' where id = :'sug';
select pg_temp.check((select status = 'dismissed' from public.model_suggestions where id = :'sug'), 'an analyst cannot change a suggestion');
select pg_temp.denied($q$insert into public.canary_trials (org_id, project_id, requested, current_model, candidate) values ('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', 'zzz', 'zzz', 'yyy')$q$, 'an analyst cannot start a trial', '42501');
select pg_temp.as_user('00000000-0000-0000-0000-00000033e2b1');
select pg_temp.check((select count(*) = 0 from public.model_suggestions where id = :'sug') and (select count(*) = 0 from public.canary_trials where id = :'trial'), 'another organization sees neither');

-- the alert rule type
reset role;
insert into public.alert_rules (org_id, name, type, params) values (:'org', 'ts-sugg', 'suggestion', '{"min_savings_usd": 10}');
select pg_temp.check(true, 'a suggestion alert rule with min_savings_usd is accepted');
select pg_temp.denied($q$insert into public.alert_rules (org_id, name, type, params) values ('$q$ || :'org' || $q$', 'ts-bad', 'suggestion', '{}')$q$, 'a suggestion rule without min_savings_usd is refused', '22023');
select pg_temp.denied($q$insert into public.alert_rules (org_id, name, type, params) values ('$q$ || :'org' || $q$', 'ts-bad', 'suggestion', '{"min_savings_usd": -1}')$q$, 'a negative threshold is refused', '22023');
insert into public.alert_rules (org_id, name, type, params) values (:'org', 'ts-q', 'quality_drop', '{"drop":0.05,"window_days":7,"min_scores":30}');
select pg_temp.check(true, 'the older rule types still validate');
select pg_temp.check((select count(*) >= 3 from public.audit_log where org_id = :'org' and action like 'canary_trials%'), 'trial changes are audited');
do $$ begin raise notice 'TRIALS AND SUGGESTIONS 3.14B-2 TESTS PASSED'; end $$;
rollback;
