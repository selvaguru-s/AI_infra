-- Module F13 test: the eval gate. Delivery starts a held-out-only check; the gate passes, fails, errors or is overridden; a request goes live only when it passed
-- or was overridden with a reason; an unreleased model is invisible to customers. One transaction, rolled back.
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
  perform set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000005500c1', 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000005500c1', true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005500a1', 'gt-owner@t.test'), ('00000000-0000-0000-0000-0000005500b1', 'gt-other@t.test'), ('00000000-0000-0000-0000-0000005500c1', 'gt-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005500c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005500a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000005500b1' \gset
insert into public.projects (org_id, name) values (:'org', 'gt-proj') returning id as proj \gset
insert into public.providers (id, display_name, badge, kind, adapter, enabled) values ('selfhost-gt', 'GT server', 'GT', 'built-in', 'selfhost', true);
insert into public.tunable_base_models (hf_repo, display_name, family, context_length, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('gt-test/Ok-1B', 'GT Ok 1B', 'gtfam', 4096, 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled and coalesce((capabilities ->> 'chat')::boolean, false) order by public_name limit 1 \gset
-- F22: only the builder (service role) or a training upload makes training datasets, so this fixture row is seeded as the service role
reset role; select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'gt-set', 'training') returning id as ds \gset
reset role;
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, held_out) select :'org', :'ds', '[{"role":"user","content":"q"}]'::jsonb, 'a' || g, 'a' || g, g > 6 from generate_series(1, 10) g;
select private.billing_apply(:'org', 'adjustment', 1000000000, 'gt-credit', 'test', '{}', null);
create function pg_temp.mk(p_name text) returns uuid language plpgsql as $$
declare v_id uuid; v_proj uuid; v_ds uuid; v_b uuid; v_src text;
begin
  select id into v_proj from public.projects where name = 'gt-proj'; select id into v_ds from public.datasets where name = 'gt-set';
  select id into v_b from public.tunable_base_models where hf_repo = 'gt-test/Ok-1B';
  select public_name into v_src from public.models where owner_org_id is null and enabled and coalesce((capabilities ->> 'chat')::boolean, false) order by public_name limit 1;
  perform pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
  v_id := public.request_own_model(v_proj, p_name, v_ds, v_b, v_src, 'cheaper');
  reset role; perform pg_temp.as_op();
  perform public.platform_own_model_quote(v_id, 5, 0.4, 1.2);
  reset role; perform pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
  perform public.own_model_accept_quote(v_id);
  reset role; perform pg_temp.as_op();
  perform public.platform_own_model_move(v_id, 'training');
  return v_id;
end $$;

-- ---- delivery starts the check
select pg_temp.mk('gt-one') as r1 \gset
reset role;
select pg_temp.as_op();
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-gt', 'gt-one-v1', null, 'no-such-judge')$f$, :'r1'), 'the judge must be a public chat model', '22023');
select pg_temp.check((select status = 'delivered' and judge_model = :'src' from public.platform_deliver_own_model(:'r1', 'selfhost-gt', 'gt-one-v1')), 'delivery without a judge uses the model it replaces');
reset role;
select eval_run_id as run1 from public.own_model_requests where id = :'r1' \gset
select pg_temp.check((select candidates = array['gt-one-v1', :'src'] and held_out_only and not compare_original and rubric_kind = 'correctness' and max_cost_usd = 2 and judge_model = :'src'
                             and status = 'queued' and progress_total = 2 * 4 and dataset_id = :'ds' and org_id = :'org' from public.eval_runs where id = :'run1'),
                     'delivery made a queued, held-out-only check of the own model and the replaced model (4 held-out examples x 2 models)');
select pg_temp.check((select enabled and not released from public.models where public_name = 'gt-one-v1' and owner_org_id = :'org'), 'the model is enabled but not released');
select pg_temp.check((select gate_tolerance = -0.05 from public.own_model_requests where id = :'r1'), 'the tolerance starts at -0.05');
-- the held-out filter is part of the run's setup
select pg_temp.denied(format($f$update public.eval_runs set held_out_only = false where id = %L$f$, :'run1'), 'a run''s held-out setting cannot change', '42501');
-- F22: only the builder (service role) or a training upload makes training datasets, so this fixture row is seeded as the service role
reset role; select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'gt-nohold', 'training') returning id as ds0 \gset
reset role;
insert into public.dataset_items (org_id, dataset_id, input_messages, held_out) values (:'org', :'ds0', '[{"role":"user","content":"q"}]', false);
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text, held_out_only) values (%L, %L, %L, array['a'], 'm', 'correctness', 'long enough rubric text', true)$f$, :'org', :'proj', :'ds0'),
  'a held-out run needs held-out items', '23514');

-- ---- pending: not finished
select pg_temp.as_op();
select pg_temp.check((select g ->> 'status' = 'pending' and g ->> 'run_status' = 'queued' from (select private.own_model_gate_calc(:'r1') g) x), 'while the check is queued the gate is pending');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'a request cannot go live while the check runs', 'P0001');
select pg_temp.denied(format($f$select public.platform_rerun_own_model_gate(%L)$f$, :'r1'), 'the check cannot be started again while it runs', 'P0001');
reset role;

-- ---- failed: 0.60 against 0.90 is 0.30 below
update public.eval_runs set status = 'done', progress_done = progress_total where id = :'run1';
select id as item from public.dataset_items where dataset_id = :'ds' and held_out order by id limit 1 \gset
insert into public.eval_results (org_id, run_id, item_id, model, score) select :'org', :'run1', i.id, m.model, case when m.model = 'gt-one-v1' then 0.6 else 0.9 end
  from public.dataset_items i cross join (values ('gt-one-v1'), (:'src')) m(model) where i.dataset_id = :'ds' and i.held_out;
select pg_temp.as_op();
select pg_temp.check((select g ->> 'status' = 'failed' and (g ->> 'own_avg')::numeric = 0.6 and (g ->> 'source_avg')::numeric = 0.9 and (g ->> 'diff')::numeric = -0.3 and g ->> 'reason' like '%0.6%0.9%' from (select private.own_model_gate_calc(:'r1') g) x),
  'a model far below the model it replaces fails the gate, with the numbers in plain words');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'a failed check blocks going live', 'P0001');
-- a wider tolerance passes it: -0.3 is allowed at exactly -0.3 (the edge counts), not at -0.29
select pg_temp.denied(format($f$select public.platform_set_own_model_tolerance(%L, 0.1)$f$, :'r1'), 'the tolerance cannot be positive', '22023');
select pg_temp.denied(format($f$select public.platform_set_own_model_tolerance(%L, -1.5)$f$, :'r1'), 'the tolerance is at least -1', '22023');
select public.platform_set_own_model_tolerance(:'r1', -0.29);
select pg_temp.check((select private.own_model_gate_calc(:'r1') ->> 'status' = 'failed'), 'at -0.29 a 0.30 gap still fails');
select public.platform_set_own_model_tolerance(:'r1', -0.30);
select pg_temp.check((select private.own_model_gate_calc(:'r1') ->> 'status' = 'passed'), 'at exactly -0.30 it passes (the edge is allowed)');
select public.platform_set_own_model_tolerance(:'r1', -0.05);
select pg_temp.check((select private.own_model_gate_calc(:'r1') ->> 'status' = 'failed'), 'back at -0.05 it fails again');
reset role;

-- ---- override: a reason, audited, then live
select pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
select pg_temp.denied(format($f$select public.platform_override_own_model_gate(%L, 'I would like to go live now please')$f$, :'r1'), 'a customer cannot override');
select pg_temp.denied(format($f$select public.platform_set_own_model_tolerance(%L, -0.5)$f$, :'r1'), 'a customer cannot change the tolerance');
select pg_temp.denied(format($f$select public.platform_rerun_own_model_gate(%L)$f$, :'r1'), 'a customer cannot run the check again');
reset role;
select pg_temp.as_op();
select pg_temp.denied(format($f$select public.platform_override_own_model_gate(%L, 'short')$f$, :'r1'), 'an override needs a real reason', '22023');
select pg_temp.check((select gate_override_reason = 'quality is fine for this narrow use case' and gate_overridden_by = '00000000-0000-0000-0000-0000005500c1' and gate_overridden_at is not null
                        from public.platform_override_own_model_gate(:'r1', 'quality is fine for this narrow use case')), 'the operator overrides with a reason');
select pg_temp.check((select g ->> 'status' = 'overridden' and (g ->> 'diff')::numeric = -0.3 from (select private.own_model_gate_calc(:'r1') g) x), 'the gate says overridden and still shows the real numbers');
reset role;
select pg_temp.check((select count(*) = 1 and bool_and(metadata ->> 'reason' = 'quality is fine for this narrow use case' and metadata -> 'gate_before' ->> 'status' = 'failed' and org_id = :'org')
                        from public.audit_log where action = 'own_model.gate_overridden' and target_id = :'r1'), 'the override is in the audit log with the gate as it was');
select pg_temp.as_op();
select pg_temp.check((select status = 'live' from public.platform_own_model_move(:'r1', 'live')), 'an overridden request goes live');
reset role;
select pg_temp.check((select enabled and released from public.models where public_name = 'gt-one-v1' and owner_org_id = :'org'), 'and its model is released');
select pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
select pg_temp.check((select count(*) = 1 from public.models where public_name = 'gt-one-v1'), 'the customer sees the released model');
select pg_temp.check((select g ->> 'status' = 'overridden' and not (g ? 'override_reason') and not (g ? 'overridden_by_email') from (select public.own_model_gate(:'r1') g) x), 'the customer sees "overridden" but never the operator''s reason');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005500b1');
select pg_temp.denied(format($f$select public.own_model_gate(%L)$f$, :'r1'), 'another org cannot read the gate');
reset role;

-- ---- passed, and the customer can read the gate (and the unreleased model stays hidden) before live
select pg_temp.mk('gt-two') as r2 \gset
reset role;
select pg_temp.as_op();
select public.platform_deliver_own_model(:'r2', 'selfhost-gt', 'gt-two-v1', null, :'src');
reset role;
select eval_run_id as run2 from public.own_model_requests where id = :'r2' \gset
update public.eval_runs set status = 'done', progress_done = progress_total where id = :'run2';
insert into public.eval_results (org_id, run_id, item_id, model, score) select :'org', :'run2', i.id, m.model, case when m.model = 'gt-two-v1' then 0.86 else 0.9 end
  from public.dataset_items i cross join (values ('gt-two-v1'), (:'src')) m(model) where i.dataset_id = :'ds' and i.held_out;
select pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
select pg_temp.check((select g ->> 'status' = 'passed' and (g ->> 'diff')::numeric = -0.04 and g ->> 'own_name' = 'gt-two-v1' and (g ->> 'own_scored')::int = 4 from (select public.own_model_gate(:'r2') g) x), 'the customer reads a passed gate: 0.86 vs 0.90 is within 0.05');
select pg_temp.check((select count(*) = 0 from public.models where public_name = 'gt-two-v1'), 'but the unreleased model is hidden from them');
reset role;
select pg_temp.as_op();
select pg_temp.check((select status = 'live' from public.platform_own_model_move(:'r2', 'live')), 'a passed request goes live without an override');
reset role;

-- ---- error: the check could not score enough, and a rerun makes a new check
select pg_temp.mk('gt-three') as r3 \gset
reset role;
select pg_temp.as_op();
select public.platform_deliver_own_model(:'r3', 'selfhost-gt', 'gt-three-v1');
reset role;
select eval_run_id as run3 from public.own_model_requests where id = :'r3' \gset
update public.eval_runs set status = 'done', progress_done = progress_total where id = :'run3';
insert into public.eval_results (org_id, run_id, item_id, model, score, error) select :'org', :'run3', i.id, m.model, null, 'credit ran out'
  from public.dataset_items i cross join (values ('gt-three-v1'), (:'src')) m(model) where i.dataset_id = :'ds' and i.held_out;
select pg_temp.as_op();
select pg_temp.check((select g ->> 'status' = 'error' and g ->> 'reason' like '%could not score enough%' from (select private.own_model_gate_calc(:'r3') g) x), 'nothing scored: the check errored (it never "passes" on zero scores)');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r3'), 'an errored check blocks going live', 'P0001');
select pg_temp.check((select eval_run_id <> :'run3' from public.platform_rerun_own_model_gate(:'r3')), 'the check can be run again: a new run replaces the old one');
select pg_temp.check((select g ->> 'status' = 'pending' from (select private.own_model_gate_calc(:'r3') g) x), 'and the gate is pending again');
reset role;
-- a failed run
update public.eval_runs set status = 'failed', error = 'the gateway was down' where id = (select eval_run_id from public.own_model_requests where id = :'r3');
select pg_temp.check((select g ->> 'status' = 'error' and g ->> 'reason' like '%gateway was down%' from (select private.own_model_gate_calc(:'r3') g) x), 'a run that failed is an error with its reason');
-- the own model that does not answer enough fails even with good scores on the few it answered (a failed run is replaced by a new run first)
select pg_temp.as_op();
select public.platform_rerun_own_model_gate(:'r3');
reset role;
update public.eval_runs set status = 'done' where id = (select eval_run_id from public.own_model_requests where id = :'r3');
insert into public.eval_results (org_id, run_id, item_id, model, score, error) select :'org', e.id, i.id, m.model, case when m.model = :'src' then 0.9 when i.id = (select id from public.dataset_items where dataset_id = :'ds' and held_out order by id limit 1) then 1.0 end, case when m.model <> :'src' and i.id <> (select id from public.dataset_items where dataset_id = :'ds' and held_out order by id limit 1) then 'down' end
  from public.eval_runs e join public.own_model_requests q on q.eval_run_id = e.id and q.id = :'r3' cross join public.dataset_items i cross join (values ('gt-three-v1'), (:'src')) m(model) where i.dataset_id = :'ds' and i.held_out;
select pg_temp.check((select g ->> 'status' = 'failed' and g ->> 'reason' like '%only 1 of 4%' from (select private.own_model_gate_calc(:'r3') g) x), 'an own model that answered 1 of 4 fails however well it scored on that one');

-- ---- a dataset with no held-out examples is delivered with no check: the gate says none and going live needs an override
-- F22: only the builder (service role) or a training upload makes training datasets, so this fixture row is seeded as the service role
reset role; select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'gt-set2', 'training') returning id as ds2 \gset
reset role;
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, held_out) values (:'org', :'ds2', '[{"role":"user","content":"q"}]', 'a', false);
select pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
select public.request_own_model(:'proj', 'gt-four', :'ds2', :'b_ok', :'src', 'cheaper') as r4 \gset
reset role; select pg_temp.as_op();
select public.platform_own_model_quote(:'r4', 5, 0.4, 1.2);
reset role; select pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
select public.own_model_accept_quote(:'r4');
reset role; select pg_temp.as_op();
select public.platform_own_model_move(:'r4', 'training');
select pg_temp.check((select status = 'delivered' and eval_run_id is null from public.platform_deliver_own_model(:'r4', 'selfhost-gt', 'gt-four-v1')), 'a dataset without held-out examples is delivered with no check');
select pg_temp.check((select g ->> 'status' = 'none' and g ->> 'reason' like '%no held-out%' from (select private.own_model_gate_calc(:'r4') g) x), 'its gate says none');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r4'), 'and going live needs an override', 'P0001');
select public.platform_override_own_model_gate(:'r4', 'there is nothing to test it on yet');
select pg_temp.check((select status = 'live' from public.platform_own_model_move(:'r4', 'live')), 'with the override it goes live');
reset role;

-- ---- the status machine still rules
select pg_temp.as_op();
select pg_temp.denied(format($f$select public.platform_override_own_model_gate(%L, 'a reason that is long enough')$f$, :'r1'), 'only a delivered model can be overridden (this one is live)', 'P0001');
select pg_temp.denied(format($f$select public.platform_set_own_model_tolerance(%L, -0.1)$f$, :'r1'), 'the tolerance is fixed once the model is live', 'P0001');
reset role;
-- an unreleased public model cannot exist, and an unreleased private model is invisible in the catalog
select pg_temp.denied($q$insert into public.models (public_name, display_name, context_length, released) values ('gt-bad-pub', 'x', 8192, false)$q$, 'a public model cannot be unreleased', '23514');
select pg_temp.as_user('00000000-0000-0000-0000-0000005500a1');
select pg_temp.check((select count(*) = 0 from public.model_catalog(:'org') where public_name = 'gt-three-v1'), 'the Models page does not list an unreleased model');
reset role;
do $$ begin raise notice 'F13 GATE TESTS PASSED'; end $$;
rollback;
