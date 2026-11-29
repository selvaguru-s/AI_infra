-- Module F16 test: a new version of an own model (v2 next to a live v1): numbering, who may ask, what is copied, delivery and the quality check naming and including the previous
-- version, the versions side by side, and a rollback of v2 that leaves v1's rule. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.as_op() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000005900c1', 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000005900c1', true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005900a1', 'vr-owner@t.test'), ('00000000-0000-0000-0000-0000005900b1', 'vr-other@t.test'),
  ('00000000-0000-0000-0000-0000005900c1', 'vr-operator@t.test'), ('00000000-0000-0000-0000-0000005900d1', 'vr-analyst@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005900c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005900a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000005900b1' \gset
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000005900d1', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'vr-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'org', 'vr-proj2') returning id as proj2 \gset
insert into public.providers (id, display_name, badge, kind, adapter, enabled) values ('selfhost-vr', 'VR server', 'VR', 'built-in', 'selfhost', true);
insert into public.tunable_base_models (hf_repo, display_name, family, context_length, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('vr-test/Ok-1B', 'VR Ok 1B', 'vrfam', 4096, 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled and coalesce((capabilities ->> 'chat')::boolean, false) order by public_name limit 1 \gset
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'vr-set', 'training') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, held_out) select :'org', :'ds', '[{"role":"user","content":"q"}]'::jsonb, 'a' || g, 'a' || g, g > 6 from generate_series(1, 10) g;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'vr-set-new', 'training') returning id as ds2 \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, held_out) select :'org', :'ds2', '[{"role":"user","content":"q"}]'::jsonb, 'b' || g, 'b' || g, g > 6 from generate_series(1, 12) g;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj2', 'vr-elsewhere', 'training') returning id as ds_other_project \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer) select :'org', :'ds_other_project', '[{"role":"user","content":"q"}]'::jsonb, 'c', 'c' from generate_series(1, 3);
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'vr-eval-set', 'eval') returning id as ds_eval \gset
select private.billing_apply(:'org', 'adjustment', 1000000000, 'vr-credit', 'test', '{}', null);

-- the full path of a request up to training, as the customer and the operator do it
create function pg_temp.to_training(p_id uuid) returns void language plpgsql as $$
begin
  perform pg_temp.as_op(); perform public.platform_own_model_quote(p_id, 5, 0.4, 1.2);
  reset role; perform pg_temp.as_user('00000000-0000-0000-0000-0000005900a1'); perform public.own_model_accept_quote(p_id);
  reset role; perform pg_temp.as_op(); perform public.platform_own_model_move(p_id, 'training');
end $$;
create function pg_temp.mk_v1() returns uuid language plpgsql as $$
declare v_id uuid; v_proj uuid; v_ds uuid; v_b uuid; v_src text;
begin
  select id into v_proj from public.projects where name = 'vr-proj'; select id into v_ds from public.datasets where name = 'vr-set';
  select id into v_b from public.tunable_base_models where hf_repo = 'vr-test/Ok-1B';
  select public_name into v_src from public.models where owner_org_id is null and enabled and coalesce((capabilities ->> 'chat')::boolean, false) order by public_name limit 1;
  perform pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
  v_id := public.request_own_model(v_proj, 'vr-m', v_ds, v_b, v_src, 'cheaper');
  reset role; perform pg_temp.to_training(v_id);
  return v_id;
end $$;

-- ---- v1 goes live the usual way
select pg_temp.mk_v1() as v1 \gset
select pg_temp.check((select version = 1 and parent_id is null from public.own_model_requests where id = :'v1'), 'a first request is version 1 with no parent');
reset role; select pg_temp.as_op();
select pg_temp.check((select status = 'delivered' from public.platform_deliver_own_model(:'v1', 'selfhost-vr', 'vr-m-v1')), 'v1 is delivered');
reset role;
select eval_run_id as run1 from public.own_model_requests where id = :'v1' \gset
select pg_temp.check((select candidates = array['vr-m-v1', :'src'] and name = 'Quality check: vr-m-v1' from public.eval_runs where id = :'run1'), 'v1''s check runs v1 and the replaced model only (there is no previous version)');
update public.eval_runs set status = 'done', progress_done = progress_total where id = :'run1';
insert into public.eval_results (org_id, run_id, item_id, model, score) select :'org', :'run1', i.id, m.model, 0.9 from public.dataset_items i cross join (values ('vr-m-v1'), (:'src')) m(model) where i.dataset_id = :'ds' and i.held_out;
select pg_temp.as_op();
select pg_temp.check((select status = 'live' from public.platform_own_model_move(:'v1', 'live')), 'v1 passed its check and is live');
reset role;

-- ---- ask for v2
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
select public.request_own_model_version(:'v1', :'ds2', 'with the newest answers') as v2 \gset
reset role;
select pg_temp.check((select version = 2 and parent_id = :'v1' and name = 'vr-m' and status = 'requested' and base_model_id = :'b_ok' and source_model = :'src' and goal = 'cheaper' and project_id = :'proj'
                             and dataset_id = :'ds2' and dataset_name = 'vr-set-new' and train_examples = 6 and held_out_examples = 6 and note = 'with the newest answers' and created_by = '00000000-0000-0000-0000-0000005900a1'
                        from public.own_model_requests where id = :'v2'), 'version 2: the name, base model, replaced model, goal and project are copied; the new dataset and note are used');
select pg_temp.check((select frozen from public.datasets where id = :'ds2'), 'its dataset is frozen');
select pg_temp.check((select note = 'Version 2 of vr-m, replacing version 1' and from_status is null and to_status = 'requested' from public.own_model_events where request_id = :'v2'), 'the history says what it is');
select pg_temp.check((select status = 'live' from public.own_model_requests where id = :'v1'), 'v1 is untouched and still live');

-- ---- who may, and what is refused
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v1', :'ds2'), 'a second new version while one is on its way is refused', 'P0001');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v2', :'ds2'), 'a request that is not live or retired cannot be the parent', 'P0001');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005900b1');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v1', :'ds2'), 'another organization cannot ask');
select pg_temp.denied(format($f$select public.own_model_versions(%L)$f$, :'v1'), 'another organization cannot read the versions');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005900d1');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v1', :'ds2'), 'an analyst cannot ask');
select pg_temp.check((select jsonb_array_length(public.own_model_versions(:'v1')) = 2), 'an analyst can read the versions');
reset role;
-- cancel v2 so the dataset checks below are not shadowed by "already on its way"
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
select public.own_model_cancel(:'v2', 'testing');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v1', :'ds_other_project'), 'a dataset of another project is refused', '22023');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v1', :'ds_eval'), 'only a training dataset can be used', '22023');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, :'v1', gen_random_uuid()), 'an unknown dataset is refused', '22023');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L, %L)$f$, :'v1', :'ds2', repeat('x', 1001)), 'the note is at most 1,000 characters', '22023');
select pg_temp.denied(format($f$select public.request_own_model_version(%L, %L)$f$, gen_random_uuid(), :'ds2'), 'an unknown parent is refused');
select public.request_own_model_version(:'v1', :'ds2') as v2b \gset
reset role;
select pg_temp.check((select version = 3 and parent_id = :'v1' from public.own_model_requests where id = :'v2b'), 'after the cancelled one the next request is version 3 (numbers are never reused)');
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1'); select public.own_model_cancel(:'v2b', 'testing'); reset role;
select pg_temp.denied(format($f$insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, version) values (%L, %L, 'vr-m', 'x', 1, 1, %L, 'r', 'l', %L, 'cheaper', 1)$f$, :'org', :'proj', :'b_ok', :'src'), 'two open requests cannot share a name and version', '23505');

-- ---- v2 for real: ask, price, pay, train, deliver
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1'); select public.request_own_model_version(:'v1', :'ds2', null) as v4 \gset
reset role;
select pg_temp.to_training(:'v4');
select pg_temp.as_op();
select pg_temp.check((select status = 'delivered' from public.platform_deliver_own_model(:'v4', 'selfhost-vr', 'vr-m-v4')), 'the new version is delivered');
reset role;
select eval_run_id as run4 from public.own_model_requests where id = :'v4' \gset
select pg_temp.check((select version = 4 and parent_id = :'v1' from public.own_model_requests where id = :'v4'), 'it is version 4 (2 and 3 were cancelled)');
select pg_temp.check((select m.enabled and not m.released and m.fallback_model = :'src' and m.owner_org_id = :'org' from public.models m where m.public_name = 'vr-m-v4'), 'its model is called vr-m-v4: enabled, not released, falls back to the replaced model');
select pg_temp.check((select count(*) = 1 and bool_and(r.input_price = 0.4 and r.output_price = 1.2 and r.provider = 'selfhost-vr' and r.provider_model_id = 'vr-m-v4') from public.model_routes r join public.models m on m.id = r.model_id where m.public_name = 'vr-m-v4'), 'with one route at the quoted prices');
select pg_temp.check((select candidates = array['vr-m-v4', :'src', 'vr-m-v1'] and name = 'Quality check: vr-m-v4' and progress_total = 3 * 6 from public.eval_runs where id = :'run4'),
  'the check runs the new version, the replaced model AND the live previous version (6 held-out examples x 3 models)');
select pg_temp.check((select status = 'live' and (select released from public.models where public_name = 'vr-m-v1') from public.own_model_requests where id = :'v1'), 'v1 is still live and callable while v4 is checked');
update public.eval_runs set status = 'done', progress_done = progress_total where id = :'run4';
insert into public.eval_results (org_id, run_id, item_id, model, score) select :'org', :'run4', i.id, m.model, case m.model when 'vr-m-v4' then 0.95 when 'vr-m-v1' then 0.85 else 0.9 end
  from public.dataset_items i cross join (values ('vr-m-v4'), (:'src'), ('vr-m-v1')) m(model) where i.dataset_id = :'ds2' and i.held_out;
select pg_temp.check((select g ->> 'status' = 'passed' and (g ->> 'own_avg')::numeric = 0.95 and (g ->> 'source_avg')::numeric = 0.9 and g ->> 'own_name' = 'vr-m-v4' from (select private.own_model_gate_calc(:'v4') g) x),
  'the gate still compares the new version with the replaced model, by its own name');
select pg_temp.check((select status = 'live' from public.platform_own_model_move(:'v4', 'live')), 'the new version goes live while v1 is still live');
reset role;
select pg_temp.check((select count(*) = 2 and bool_and(m.enabled and m.released) from public.models m where m.public_name in ('vr-m-v1', 'vr-m-v4') and m.owner_org_id = :'org'), 'both versions are callable');

-- ---- the versions side by side
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
select pg_temp.check((select jsonb_array_length(g) = 2 and g -> 0 ->> 'model' = 'vr-m-v1' and g -> 1 ->> 'model' = 'vr-m-v4' from (select public.own_model_versions(:'v4') g) x), 'the list has the two versions that ever trained, oldest first (cancelled ones are left out)');
select pg_temp.check((select (g -> 1 ->> 'version')::int = 4 and g -> 1 ->> 'parent_model' = 'vr-m-v1' and (g -> 1 ->> 'own_avg')::numeric = 0.95 and (g -> 1 ->> 'parent_avg')::numeric = 0.85 and (g -> 1 ->> 'source_avg')::numeric = 0.9
                             and (g -> 1 ->> 'parent_scored')::int = 6 and g -> 1 ->> 'gate_status' = 'passed' and g -> 1 ->> 'dataset_name' = 'vr-set-new' and g -> 1 ->> 'live_since' is not null from (select public.own_model_versions(:'v1') g) x),
  'v4 against v1: the check scored 0.95 against 0.85 (the replaced model 0.9)');
select pg_temp.check((select g -> 0 ->> 'parent_model' is null and (g -> 0 ->> 'parent_avg') is null and (g -> 0 ->> 'parent_scored')::int = 0 from (select public.own_model_versions(:'v1') g) x), 'v1 has nothing to compare against');
reset role;

-- ---- a rollout of the new version next to v1's rule; rolling v4 back leaves v1's rule serving
insert into public.model_rules (org_id, scope, scope_id, pattern, action, target, priority, split_pct) values (:'org', 'project', :'proj', :'src', 'model', 'vr-m-v1', 100, 100);
insert into public.model_rules (org_id, scope, scope_id, pattern, action, target, priority, split_pct) values (:'org', 'project', :'proj', :'src', 'model', 'vr-m-v4', 90, 25) returning id as rule4 \gset
insert into public.canary_trials (org_id, project_id, rule_id, requested, current_model, candidate, split_pct) values (:'org', :'proj', :'rule4', :'src', 'vr-m-v1', 'vr-m-v4', 25);
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
select pg_temp.check((select g -> 1 ->> 'rollout_state' = 'running' and (g -> 1 ->> 'rollout_pct')::int = 25 and g -> 0 ->> 'rollout_state' = 'rules' and (g -> 0 ->> 'rollout_pct')::int = 0 from (select public.own_model_versions(:'v1') g) x),
  'v4 is at 25% as a trial; v1 is served by a rule made by hand');
select pg_temp.check((select (g ->> 'rules_removed')::int = 1 from (select public.own_model_rollout_stop(:'v4') g) x), 'rolling v4 back removes only its own rule');
reset role;
select pg_temp.check((select count(*) = 1 from public.model_rules where org_id = :'org' and target = 'vr-m-v1') and (select count(*) = 0 from public.model_rules where target = 'vr-m-v4'), 'v1''s rule is still there: requests go to v1 again');

-- ---- the operator's view
select pg_temp.as_op();
select pg_temp.check((select (x ->> 'version')::int = 4 from jsonb_array_elements(public.platform_list_own_models('live') -> 'requests') x where x ->> 'id' = :'v4'), 'the operator queue shows the version');
select pg_temp.check((select jsonb_array_length(public.platform_own_model_versions(:'v1')) = 2), 'the operator reads the versions');
select pg_temp.denied(format($f$select public.platform_own_model_versions(%L)$f$, gen_random_uuid()), 'an unknown request is refused', 'P0002');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005900a1');
select pg_temp.denied(format($f$select public.platform_own_model_versions(%L)$f$, :'v1'), 'a customer cannot use the operator list');
reset role;

-- ---- retiring v1 while v4 is live removes v1's rule and leaves v4
select pg_temp.as_op();
select pg_temp.check((select status = 'retired' from public.platform_own_model_move(:'v1', 'retired')), 'v1 is retired');
reset role;
select pg_temp.check((select count(*) = 0 from public.model_rules where org_id = :'org' and target = 'vr-m-v1') and (select enabled and released from public.models where public_name = 'vr-m-v4'), 'its rule went with it and v4 is untouched');
do $$ begin raise notice 'F16 VERSION TESTS PASSED'; end $$;
rollback;
