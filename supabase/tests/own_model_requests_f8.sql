-- Module F8 test: own-model requests (roles, RLS, submit rules, dataset freeze, every legal and illegal status move, events, open-name uniqueness).
-- One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.as_admin(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004800a1', 'om-owner@t.test'), ('00000000-0000-0000-0000-0000004800b1', 'om-other@t.test'),
  ('00000000-0000-0000-0000-0000004800a2', 'om-analyst@t.test'), ('00000000-0000-0000-0000-0000004800a3', 'om-dev@t.test'), ('00000000-0000-0000-0000-0000004800a4', 'om-admin@t.test'),
  ('00000000-0000-0000-0000-0000004800c1', 'om-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000004800c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000004800a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000004800b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000004800a2', '00000000-0000-0000-0000-0000004800a3', '00000000-0000-0000-0000-0000004800a4'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000004800a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000004800a3', 'developer'), (:'org', '00000000-0000-0000-0000-0000004800a4', 'admin');
insert into public.projects (org_id, name) values (:'org', 'om-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'om-other-proj') returning id as oproj \gset
select public_name as src from public.models where owner_org_id is null and enabled order by public_name limit 1 \gset

-- base models: ok (3..10 examples), big (needs 10), small (takes at most 2), off (switched off)
insert into public.providers (id, display_name, badge, kind, adapter) values ('selfhost-f8', 'F8 server', 'F8', 'built-in', 'selfhost');
insert into public.tunable_base_models (hf_repo, display_name, min_examples, max_examples, license, license_url, license_checked_at, enabled) values
  ('om-test/Ok-1B', 'Ok 1B', 3, 10, 'MIT', 'https://example.com/l', current_date, true), ('om-test/Big-7B', 'Big 7B', 10, 100, 'MIT', 'https://example.com/l', current_date, true),
  ('om-test/Small-1B', 'Small 1B', 1, 2, 'MIT', 'https://example.com/l', current_date, true), ('om-test/Off-1B', 'Off 1B', 1, 100, null, null, null, false);
select id as b_ok from public.tunable_base_models where hf_repo = 'om-test/Ok-1B' \gset
select id as b_big from public.tunable_base_models where hf_repo = 'om-test/Big-7B' \gset
select id as b_small from public.tunable_base_models where hf_repo = 'om-test/Small-1B' \gset
select id as b_off from public.tunable_base_models where hf_repo = 'om-test/Off-1B' \gset
-- a training dataset (4 train + 2 held out), an eval dataset, and another org's dataset
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'train-set', 'training') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, held_out) select :'org', :'ds', '[{"role":"user","content":"q"}]'::jsonb, 'a' || g, 'a' || g, g > 4 from generate_series(1, 6) g;
insert into public.datasets (org_id, project_id, name) values (:'org', :'proj', 'eval-set') returning id as evalds \gset
insert into public.datasets (org_id, project_id, name, purpose) values (:'other', :'oproj', 'theirs', 'training') returning id as ods \gset

-- ---- submitting
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a3');
select public.request_own_model(:'proj', 'support-bot', :'ds', :'b_ok', :'src', 'cheaper', 'please') as r1 \gset
select pg_temp.check((select status = 'requested' and train_examples = 4 and held_out_examples = 2 and dataset_name = 'train-set' and dataset_version = 1 and base_model_repo = 'om-test/Ok-1B'
                      and source_model = :'src' and goal = 'cheaper' and created_by = '00000000-0000-0000-0000-0000004800a3' from public.own_model_requests where id = :'r1'), 'a developer submits a request (4 training and 2 held-out examples counted)');
select pg_temp.check((select frozen from public.datasets where id = :'ds'), 'submitting freezes the dataset');
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages) values (%L, %L, '[{"role":"user","content":"x"}]')$f$, :'org', :'ds'), 'a frozen dataset takes no new examples', '23514');
select pg_temp.check((select count(*) = 1 and bool_and(to_status = 'requested' and actor_kind = 'customer' and from_status is null) from public.own_model_events where request_id = :'r1'), 'the history has the first line');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'Bad Name', %L, %L, %L, 'cheaper')$f$, :'proj', :'ds', :'b_ok', :'src'), 'the name is checked', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x1', %L, %L, %L, 'cheapest')$f$, :'proj', :'ds', :'b_ok', :'src'), 'the goal is checked', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'support-bot', %L, %L, %L, 'cheaper')$f$, :'proj', :'ds', :'b_ok', :'src'), 'an open request cannot reuse a name', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x2', %L, %L, %L, 'cheaper')$f$, :'proj', :'evalds', :'b_ok', :'src'), 'an evaluation dataset cannot be used', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x3', %L, %L, %L, 'cheaper')$f$, :'proj', :'ods', :'b_ok', :'src'), 'another org''s dataset cannot be used', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x4', %L, %L, %L, 'cheaper')$f$, :'proj', :'ds', :'b_off', :'src'), 'a switched-off base model cannot be chosen', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x5', %L, %L, %L, 'cheaper')$f$, :'proj', :'ds', :'b_big', :'src'), 'too few examples for the base model', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x6', %L, %L, %L, 'cheaper')$f$, :'proj', :'ds', :'b_small', :'src'), 'too many examples for the base model', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x7', %L, %L, 'no-such-model', 'cheaper')$f$, :'proj', :'ds', :'b_ok'), 'the model it replaces must be a public model', '22023');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x8', %L, %L, %L, 'cheaper')$f$, :'oproj', :'ods', :'b_ok', :'src'), 'a member cannot submit for another org''s project', '42501');
select pg_temp.denied(format($f$insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal) values (%L, %L, 'direct', 'x', 1, 1, %L, 'a/b', 'A', %L, 'cheaper')$f$, :'org', :'proj', :'b_ok', :'src'), 'nobody writes the table directly');
select pg_temp.denied(format($f$update public.own_model_requests set status = 'live' where id = %L$f$, :'r1'), 'nobody updates the table directly');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a2');
select pg_temp.check((select count(*) = 1 from public.own_model_requests) and (select count(*) = 1 from public.own_model_events), 'an analyst can read requests and history');
select pg_temp.denied(format($f$select public.request_own_model(%L, 'x9', %L, %L, %L, 'cheaper')$f$, :'proj', :'ds', :'b_ok', :'src'), 'an analyst cannot submit');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004800b1');
select pg_temp.check((select count(*) = 0 from public.own_model_requests where org_id = :'org') and (select count(*) = 0 from public.own_model_events where org_id = :'org'), 'another org sees nothing');
select pg_temp.denied(format($f$select public.own_model_cancel(%L)$f$, :'r1'), 'another org cannot cancel it');
reset role;

-- ---- the moves
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a1');
select pg_temp.denied(format($f$select public.own_model_accept_quote(%L)$f$, :'r1'), 'a request that is not quoted cannot be accepted', 'P0001');
select pg_temp.denied(format($f$select public.platform_own_model_quote(%L, 10, 1, 2)$f$, :'r1'), 'a customer cannot quote');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'training')$f$, :'r1'), 'a customer cannot use the operator moves');
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000004800c1');
select pg_temp.denied(format($f$select public.platform_own_model_quote(%L, null, 1, 2)$f$, :'r1'), 'a quote needs all three prices', '22023');
select pg_temp.denied(format($f$select public.platform_own_model_quote(%L, -5, 1, 2)$f$, :'r1'), 'prices cannot be negative', '22023');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'training')$f$, :'r1'), 'requested cannot jump to training', 'P0001');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'quoted')$f$, :'r1'), 'quoting goes through the quote function', '22023');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'accepted')$f$, :'r1'), 'the operator cannot accept for the customer');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'cancelled')$f$, :'r1'), 'the operator cannot cancel for the customer');
select public.platform_own_model_quote(:'r1', 120, 0.5, 1.5, 'first quote');
select public.platform_own_model_quote(:'r1', 100, 0.4, 1.2, 'better price');
select pg_temp.check((select status = 'quoted' and train_price_usd = 100 and input_price_per_1m = 0.4 and quote_note = 'better price' and quoted_at is not null from public.own_model_requests where id = :'r1'), 'a quote can be replaced while it is open');
reset role;
-- accepting a quote now charges it (F10b): give the org enough credit (the charge itself is tested in own_model_charge_f10b.sql)
select private.billing_apply(:'org', 'adjustment', 1000000000, 'f8-test-credit', 'test', '{}', null);
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a3');
select pg_temp.denied(format($f$select public.own_model_accept_quote(%L)$f$, :'r1'), 'a developer cannot accept a quote (it spends money)');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a4');
select pg_temp.check((select status = 'accepted' and accepted_at is not null from public.own_model_accept_quote(:'r1')), 'an admin accepts the quote');
select pg_temp.denied(format($f$select public.own_model_accept_quote(%L)$f$, :'r1'), 'it cannot be accepted twice', 'P0001');
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000004800c1');
select pg_temp.denied(format($f$select public.platform_own_model_quote(%L, 1, 1, 1)$f$, :'r1'), 'an accepted request cannot be re-quoted', 'P0001');
select public.platform_own_model_move(:'r1', 'training', 'training has started');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a1');
select pg_temp.denied(format($f$select public.own_model_cancel(%L)$f$, :'r1'), 'a customer cannot cancel once training has started', 'P0001');
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000004800c1');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'training cannot jump to live', 'P0001');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'delivered')$f$, :'r1'), 'delivering goes through the deliver function', '22023');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'a request cannot go live before it is delivered', 'P0001');
select public.platform_deliver_own_model(:'r1', 'selfhost-f8', 'support-bot-v1');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'a delivered request cannot go live before its quality check passed or was overridden', 'P0001');
select public.platform_override_own_model_gate(:'r1', 'released by hand in the status machine test');
select public.platform_own_model_move(:'r1', 'live');
select public.platform_own_model_move(:'r1', 'retired');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'a retired request is final', 'P0001');
reset role;
select pg_temp.check((select array_agg(coalesce(from_status, '-') || '>' || to_status || ':' || actor_kind order by id) =
  array['->requested:customer'::text, 'requested>quoted:operator', 'quoted>quoted:operator', 'quoted>accepted:customer', 'accepted>training:operator', 'training>delivered:operator', 'delivered>live:operator', 'live>retired:operator']
  from public.own_model_events where request_id = :'r1'), 'the history lists every move in order, with who made it');
select pg_temp.denied(format($f$update public.own_model_events set note = 'x' where request_id = %L$f$, :'r1'), 'the history cannot be edited', 'P0001');
select pg_temp.denied(format($f$delete from public.own_model_events where request_id = %L$f$, :'r1'), 'the history cannot be deleted line by line', 'P0001');

-- ---- cancel, reject, failed, name reuse
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a3');
select public.request_own_model(:'proj', 'support-bot', :'ds', :'b_ok', :'src', 'faster') as r2 \gset
select pg_temp.check((select status = 'requested' and goal = 'faster' from public.own_model_requests where id = :'r2'), 'after the first request is retired the name can be used again');
select pg_temp.check((select status = 'cancelled' from public.own_model_cancel(:'r2', 'changed my mind')), 'a developer cancels before a quote');
select public.request_own_model(:'proj', 'support-bot', :'ds', :'b_ok', :'src', 'better') as r3 \gset
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000004800c1');
select public.platform_own_model_move(:'r3', 'rejected', 'we cannot train this one');
select pg_temp.check((select status = 'rejected' from public.own_model_requests where id = :'r3') and (select note = 'we cannot train this one' from public.own_model_events where request_id = :'r3' and to_status = 'rejected'), 'the operator can reject, with a note the customer reads');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a1');
select public.request_own_model(:'proj', 'support-bot', :'ds', :'b_ok', :'src', 'cheaper') as r4 \gset
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000004800c1');
select public.platform_own_model_quote(:'r4', 50, 0.1, 0.2);
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004800a4');
select public.own_model_accept_quote(:'r4');
select pg_temp.check((select status = 'cancelled' from public.own_model_cancel(:'r4')), 'an accepted request can still be cancelled before training');
reset role;
do $$ begin raise notice 'F8 OWN MODEL REQUESTS TESTS PASSED'; end $$;
rollback;
