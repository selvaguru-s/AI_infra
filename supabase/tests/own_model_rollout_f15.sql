-- Module F15 test: the rollout of a live own model (split rule + trial), its state, stopping it, and the safety net that removes it when the model goes away. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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
-- what the dashboard does to start a rollout: a split rule, two monitors, the trial
create function pg_temp.start_rollout(p_org uuid, p_proj uuid, p_src text, p_model text, p_pct int) returns uuid language plpgsql as $$
declare v_rule uuid; v_c uuid; v_b uuid; v_t uuid;
begin
  delete from public.quality_monitors where project_id = p_proj;   -- a project holds at most 5 monitors and every rollout makes 2; the earlier ones were asserted before this
  insert into public.model_rules (org_id, scope, scope_id, pattern, action, target, priority, enabled, split_pct) values (p_org, 'project', p_proj, p_src, 'model', p_model, 100, true, p_pct) returning id into v_rule;
  insert into public.quality_monitors (org_id, project_id, name, sample_rate, tag, rubric_text) values (p_org, p_proj, 'Trial: ' || p_model, 0.5, 'canary_rule=' || left(v_rule::text, 8), 'Judge whether the answer is correct.') returning id into v_c;
  insert into public.quality_monitors (org_id, project_id, name, sample_rate, model, rubric_text) values (p_org, p_proj, 'Trial baseline: ' || p_src, 0.05, p_src, 'Judge whether the answer is correct.') returning id into v_b;
  insert into public.canary_trials (org_id, project_id, rule_id, requested, current_model, candidate, split_pct, canary_monitor_id, baseline_monitor_id) values (p_org, p_proj, v_rule, p_src, p_src, p_model, p_pct, v_c, v_b) returning id into v_t;
  return v_t;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005800a1', 'ro-owner@t.test'), ('00000000-0000-0000-0000-0000005800b1', 'ro-other@t.test'),
  ('00000000-0000-0000-0000-0000005800c1', 'ro-operator@t.test'), ('00000000-0000-0000-0000-0000005800d1', 'ro-analyst@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005800c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005800a1' \gset
select org_id as org_b from public.org_members where user_id = '00000000-0000-0000-0000-0000005800b1' \gset
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000005800d1', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'ro-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'org_b', 'ro-proj-b') returning id as proj_b \gset
insert into public.tunable_base_models (hf_repo, display_name, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('ro-test/Ok-1B', 'RO Ok 1B', 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled order by public_name limit 1 \gset
insert into public.models (public_name, owner_org_id, display_name, family, capabilities, kind, context_length, enabled, released, fallback_model)
  values ('ro-live-v1', :'org', 'ro-live-v1', 'x', '{"chat": true}', 'chat', 8192, true, true, :'src') returning id as m_live \gset
insert into public.models (public_name, owner_org_id, display_name, family, capabilities, kind, context_length, enabled, released)
  values ('ro-plain-private', :'org', 'ro-plain-private', 'x', '{"chat": true}', 'chat', 8192, true, true) returning id as m_plain \gset
insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, status, train_price_usd, input_price_per_1m, output_price_per_1m, model_id)
  values (:'org', :'proj', 'ro-live', 'd', 1, 10, :'b_ok', 'ro-test/Ok-1B', 'RO', :'src', 'cheaper', 'live', 1, 1, 1, :'m_live') returning id as live \gset
insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, status)
  values (:'org', :'proj', 'ro-req', 'd', 1, 10, :'b_ok', 'ro-test/Ok-1B', 'RO', :'src', 'cheaper', 'requested') returning id as req \gset

-- ---- state
select pg_temp.check((select g ->> 'state' = 'none' and g ->> 'model' = 'ro-live-v1' and g ->> 'requested' = :'src' from (select private.own_model_rollout_calc(:'live') g) x), 'no rule yet: state none, with the model and the name it replaces');
select pg_temp.check((select g ->> 'state' = 'none' and g -> 'model' = 'null'::jsonb from (select private.own_model_rollout_calc(:'req') g) x), 'a request without a model has no rollout');
select pg_temp.as_user('00000000-0000-0000-0000-0000005800a1');
select pg_temp.start_rollout(:'org', :'proj', :'src', 'ro-live-v1', 25) as t1 \gset
select pg_temp.check((select g ->> 'state' = 'running' and (g ->> 'pct')::int = 25 and g ->> 'trial_id' = :'t1' and g ->> 'since' is not null from (select public.own_model_rollout(:'live') g) x), 'a member starts 25%: running, 25, the trial, since when');
update public.model_rules set split_pct = 5 where target = 'ro-live-v1';
update public.canary_trials set split_pct = 5 where id = :'t1';
select pg_temp.check((select (g ->> 'pct')::int = 5 and g ->> 'state' = 'running' from (select public.own_model_rollout(:'live') g) x), 'moving to 5% changes the share, not the trial (the rule is the truth)');
update public.model_rules set enabled = false where target = 'ro-live-v1';
select pg_temp.check((select g ->> 'state' = 'paused' and (g ->> 'pct')::int = 0 from (select public.own_model_rollout(:'live') g) x), 'a rule switched off by hand on the Model rules page: paused, 0%');
update public.model_rules set enabled = true where target = 'ro-live-v1';
reset role;

-- ---- who may do what
select pg_temp.as_user('00000000-0000-0000-0000-0000005800d1');
select pg_temp.check((select g ->> 'state' = 'running' from (select public.own_model_rollout(:'live') g) x), 'an analyst reads the state');
select pg_temp.denied(format($f$select public.own_model_rollout_stop(%L)$f$, :'live'), 'an analyst cannot roll back');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005800b1');
select pg_temp.denied(format($f$select public.own_model_rollout(%L)$f$, :'live'), 'another org cannot read the state');
select pg_temp.denied(format($f$select public.own_model_rollout_stop(%L)$f$, :'live'), 'another org cannot roll back');
select pg_temp.denied(format($f$select public.platform_stop_own_model_rollout(%L)$f$, :'live'), 'a customer cannot use the operator stop');
select pg_temp.denied(format($f$select public.platform_own_model_rollout(%L)$f$, :'live'), 'a customer cannot use the operator state');
reset role;

-- ---- apply (100%) and roll back from it
select pg_temp.as_user('00000000-0000-0000-0000-0000005800a1');
update public.canary_trials set status = 'applied', ended_at = now() where id = :'t1';
update public.model_rules set split_pct = 100 where target = 'ro-live-v1';
select pg_temp.check((select g ->> 'state' = 'full' and (g ->> 'pct')::int = 100 from (select public.own_model_rollout(:'live') g) x), 'applied: full, 100%');
select pg_temp.check((select (g ->> 'rules_removed')::int = 1 from (select public.own_model_rollout_stop(:'live') g) x), 'the owner rolls back: one rule removed');
select pg_temp.check((select g ->> 'state' = 'none' from (select public.own_model_rollout(:'live') g) x), 'state is none again');
select pg_temp.check((select status = 'applied' and rule_id is null and note like 'Rolled back by a team member%' from public.canary_trials where id = :'t1'), 'the applied trial stays as a record with a note and no rule');
select pg_temp.check((select (g ->> 'rules_removed')::int = 0 from (select public.own_model_rollout_stop(:'live') g) x), 'rolling back twice is harmless');
reset role;

-- ---- a rule made by hand (no trial)
insert into public.model_rules (org_id, scope, pattern, action, target, split_pct) values (:'org', 'org', :'src', 'model', 'ro-live-v1', 100);
select pg_temp.check((select g ->> 'state' = 'rules' and (g ->> 'rules')::int = 1 from (select private.own_model_rollout_calc(:'live') g) x), 'a rule made by hand is reported as rules');
-- a rule of ANOTHER org that has the same target name, and a rule for a plain private model, must survive every stop below
insert into public.model_rules (org_id, scope, pattern, action, target) values (:'org_b', 'org', :'src', 'model', 'ro-live-v1');
insert into public.model_rules (org_id, scope, pattern, action, target) values (:'org', 'org', 'ro-x*', 'model', 'ro-plain-private');

-- ---- a running trial is discarded, its monitors are paused, a hand-made rule (org scope) goes too
select pg_temp.as_user('00000000-0000-0000-0000-0000005800a1');
select pg_temp.start_rollout(:'org', :'proj', :'src', 'ro-live-v1', 25) as t2 \gset
select pg_temp.check((select g ->> 'state' = 'running' from (select public.own_model_rollout(:'live') g) x), 'a new rollout after the first was rolled back: running again');
select pg_temp.check((select (g ->> 'rules_removed')::int = 2 from (select public.own_model_rollout_stop(:'live') g) x), 'rolling back removes the trial''s rule and the hand-made one');
reset role;
select pg_temp.check((select status = 'discarded' and ended_at is not null and rule_id is null from public.canary_trials where id = :'t2'), 'the running trial is discarded');
select pg_temp.check((select count(*) = 2 and bool_and(not m.enabled) from public.quality_monitors m join public.canary_trials t on m.id in (t.canary_monitor_id, t.baseline_monitor_id) where t.id = :'t2'), 'both of its monitors are paused');
select pg_temp.check((select count(*) = 1 from public.model_rules where org_id = :'org_b' and target = 'ro-live-v1') and (select count(*) = 1 from public.model_rules where target = 'ro-plain-private'), 'another org''s rule and a plain private model''s rule are untouched');

-- ---- the safety net: retiring the model removes the rollout by itself (the real operator function)
select pg_temp.as_user('00000000-0000-0000-0000-0000005800a1');
select pg_temp.start_rollout(:'org', :'proj', :'src', 'ro-live-v1', 5) as t3 \gset
reset role;
select set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000005800c1', 'role', 'authenticated', 'aal', 'aal2')::text, true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000005800c1', true);
select pg_temp.check((select status = 'retired' from public.platform_own_model_move(:'live', 'retired')), 'the operator retires the model');
select pg_temp.check((select count(*) = 0 from public.model_rules where org_id = :'org' and target = 'ro-live-v1'), 'its rule is gone in the same step');
select pg_temp.check((select status = 'discarded' and rule_id is null and note like 'Stopped automatically%' from public.canary_trials where id = :'t3'), 'its trial is discarded with the reason');
select pg_temp.check((select count(*) = 1 from public.model_rules where org_id = :'org_b' and target = 'ro-live-v1'), 'the other org''s rule with the same name is still there');
select pg_temp.check((select g ->> 'state' = 'none' from (select private.own_model_rollout_calc(:'live') g) x), 'and a retired model has no rollout');

-- a plain private model (not an own model) being switched off keeps its rules: the safety net is for own models only
update public.models set enabled = false, released = false where id = :'m_plain';
select pg_temp.check((select count(*) = 1 from public.model_rules where target = 'ro-plain-private'), 'switching off a plain private model does not delete its rules');

-- ---- the operator's stop and view (a second live model so there is something to stop)
update public.models set enabled = true, released = true where id = :'m_live';
update public.own_model_requests set status = 'live' where id = :'live';
select pg_temp.start_rollout(:'org', :'proj', :'src', 'ro-live-v1', 25) as t4 \gset
select pg_temp.check((select g ->> 'state' = 'running' and (g ->> 'pct')::int = 25 from (select public.platform_own_model_rollout(:'live') g) x), 'the operator sees the state');
select pg_temp.denied(format($f$select public.platform_stop_own_model_rollout(%L, %L)$f$, :'live', repeat('x', 301)), 'the note is at most 300 characters', '22023');
select pg_temp.check((select (g ->> 'rules_removed')::int = 1 from (select public.platform_stop_own_model_rollout(:'live', 'the answers drifted') g) x), 'the operator stops the rollout with a note');
select pg_temp.check((select status = 'discarded' and note = 'Stopped by the operator: the answers drifted' from public.canary_trials where id = :'t4'), 'the trial says who stopped it and why');
select pg_temp.check((select count(*) = 1 from public.audit_log where action = 'own_model.rollout_stopped' and target_id = :'live' and metadata ->> 'note' = 'the answers drifted'), 'the operator''s stop is in the audit log');
select pg_temp.denied(format($f$select public.platform_stop_own_model_rollout(%L)$f$, gen_random_uuid()), 'an unknown request is refused', 'P0002');
do $$ begin raise notice 'F15 ROLLOUT TESTS PASSED'; end $$;
rollback;
