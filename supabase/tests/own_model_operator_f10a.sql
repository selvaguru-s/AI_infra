-- Module F10a test: the operator's queue of own-model requests and the audited export of training data. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005100a1', 'ex-owner@t.test'), ('00000000-0000-0000-0000-0000005100b1', 'ex-other@t.test'), ('00000000-0000-0000-0000-0000005100c1', 'ex-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005100c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005100a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000005100b1' \gset
insert into public.projects (org_id, name) values (:'org', 'ex-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ex-other-proj') returning id as oproj \gset
insert into public.tunable_base_models (hf_repo, display_name, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('ex-test/Ok-1B', 'Ex Ok 1B', 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled order by public_name limit 1 \gset
-- 4 training examples (one has no expected answer, one is excluded, one has a blank answer) and 2 held out
insert into public.datasets (org_id, project_id, name, purpose, report) values (:'org', :'proj', 'ex-set', 'training', '{"read": 9, "kept": 6}') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, held_out, included) values
  (:'org', :'ds', '[{"role":"user","content":"q1"}]', 'orig1', 'exp1', false, true),
  (:'org', :'ds', '[{"role":"user","content":"q2"}]', 'orig2', null, false, true),
  (:'org', :'ds', '[{"role":"user","content":"q3"}]', 'orig3', 'exp3', false, false),
  (:'org', :'ds', '[{"role":"user","content":"q4"}]', '   ', null, false, true),
  (:'org', :'ds', '[{"role":"user","content":"q5"}]', 'orig5', 'exp5', true, true),
  (:'org', :'ds', '[{"role":"user","content":"q6"}]', 'orig6', 'exp6', true, true);
insert into public.datasets (org_id, project_id, name, purpose) values (:'other', :'oproj', 'their-set', 'training') returning id as ods \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, held_out) values (:'other', :'ods', '[{"role":"user","content":"secret"}]', 'theirs', false);
insert into public.own_model_requests (org_id, project_id, name, dataset_id, dataset_name, dataset_version, train_examples, held_out_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, created_by)
  values (:'org', :'proj', 'ex-one', :'ds', 'ex-set', 1, 2, 2, :'b_ok', 'ex-test/Ok-1B', 'Ex Ok 1B', :'src', 'cheaper', '00000000-0000-0000-0000-0000005100a1') returning id as r1 \gset
insert into public.own_model_requests (org_id, project_id, name, dataset_id, dataset_name, dataset_version, train_examples, held_out_examples, base_model_id, base_model_repo, base_model_label, source_model, goal)
  values (:'other', :'oproj', 'ex-two', :'ods', 'their-set', 1, 1, 0, :'b_ok', 'ex-test/Ok-1B', 'Ex Ok 1B', :'src', 'better') returning id as r2 \gset
insert into public.own_model_events (request_id, org_id, to_status, actor_kind) values (:'r1', :'org', 'requested', 'customer'), (:'r2', :'other', 'requested', 'customer');

-- ---- customers and the public cannot use any of it
select pg_temp.as_user('00000000-0000-0000-0000-0000005100a1');
select pg_temp.denied('select public.platform_list_own_models()', 'a customer cannot list the queue');
select pg_temp.denied(format($f$select public.platform_get_own_model(%L)$f$, :'r1'), 'a customer cannot open a request through the operator function (not even their own)');
select pg_temp.denied(format($f$select public.platform_export_training_dataset(%L, 'train')$f$, :'r1'), 'a customer cannot export');
select pg_temp.denied('select count(*) from public.own_model_exports', 'a customer cannot read the export log');
select pg_temp.denied(format($f$insert into public.own_model_exports (request_id, org_id, part, row_count) values (%L, %L, 'train', 1)$f$, :'r1', :'org'), 'a customer cannot write the export log');
reset role;
set local role anon;
select pg_temp.denied('select public.platform_list_own_models()', 'anonymous cannot list the queue');
reset role;

-- ---- the operator
select pg_temp.as_user('00000000-0000-0000-0000-0000005100c1');
select pg_temp.check((select jsonb_array_length(public.platform_list_own_models() -> 'requests') >= 2 and (public.platform_list_own_models() -> 'counts' ->> 'requested')::int >= 2), 'the operator lists requests of every org, with counts');
select pg_temp.check((select jsonb_array_length(public.platform_list_own_models('requested') -> 'requests') >= 2 and (select count(*) from jsonb_array_elements(public.platform_list_own_models('training') -> 'requests') r where r ->> 'status' <> 'training') = 0), 'the list filters by status');
select pg_temp.check((select r ->> 'customer_email' = 'ex-owner@t.test' and r ->> 'project_name' = 'ex-proj' and r ->> 'org_name' is not null
                        from jsonb_array_elements(public.platform_list_own_models() -> 'requests') r where r ->> 'id' = :'r1'), 'a row shows the customer, org and project');
select pg_temp.denied('select public.platform_list_own_models(''bogus'')', 'an unknown status is refused', '22023');
select pg_temp.denied(format($f$select public.platform_get_own_model(%L)$f$, gen_random_uuid()), 'an unknown request is refused', 'P0002');
select pg_temp.check((select (g -> 'report' ->> 'kept')::int = 6 and jsonb_array_length(g -> 'preview' -> 'train') = 2 and jsonb_array_length(g -> 'preview' -> 'held_out') = 2
                             and (select array_agg(a ->> 'answer' order by a ->> 'answer') from jsonb_array_elements(g -> 'preview' -> 'train') a) = array['exp1', 'orig2']
                             and jsonb_array_length(g -> 'events') = 1 and (g ->> 'dataset_available')::boolean is true and (g ->> 'can_export')::boolean is false
                        from (select public.platform_get_own_model(:'r1') g) x), 'the detail has the report, a preview (included items only, the expected answer when there is one), the history');
-- exports are refused until the request is quoted, and work while it is quoted, accepted or training
select pg_temp.denied(format($f$select public.platform_export_training_dataset(%L, 'train')$f$, :'r1'), 'a request that is only requested cannot be exported', 'P0001');
select public.platform_own_model_quote(:'r1', 100, 0.4, 1.2, 'q');
select pg_temp.denied(format($f$select public.platform_export_training_dataset(%L, 'both')$f$, :'r1'), 'the part is checked', '22023');
select pg_temp.check((select (select array_agg(a ->> 'answer' order by a ->> 'answer') from jsonb_array_elements(x) a) = array['exp1', 'orig2'] and (select count(*) from jsonb_array_elements(x) a where a -> 'messages' -> 0 ->> 'content' in ('q1', 'q2')) = 2
                        from (select public.platform_export_training_dataset(:'r1', 'train') x) y), 'the training part has the included, non-held-out, non-blank examples (the expected answer is used when there is one)');
select pg_temp.check((select (select array_agg(a ->> 'answer' order by a ->> 'answer') from jsonb_array_elements(x) a) = array['exp5', 'exp6'] from (select public.platform_export_training_dataset(:'r1', 'held_out') x) y), 'the held-out part has the test examples');
select pg_temp.check((select (g ->> 'can_export')::boolean and jsonb_array_length(g -> 'exports') = 2 and g -> 'exports' -> 0 ->> 'actor_email' = 'ex-operator@t.test' from (select public.platform_get_own_model(:'r1') g) x), 'the detail shows the export log');
select pg_temp.denied(format($f$update public.own_model_exports set row_count = 0 where request_id = %L$f$, :'r1'), 'the export log cannot be changed (even by the operator role)');
reset role;
select pg_temp.check((select count(*) = 2 and bool_and(actor = '00000000-0000-0000-0000-0000005100c1' and row_count = 2 and org_id = :'org') from public.own_model_exports where request_id = :'r1'), 'each export wrote one audit row (who, how many)');
select pg_temp.denied(format($f$update public.own_model_exports set row_count = 0 where request_id = %L$f$, :'r1'), 'not even by a superuser', 'P0001');
select pg_temp.denied(format($f$delete from public.own_model_exports where request_id = %L$f$, :'r1'), 'it cannot be deleted while the request exists', 'P0001');
select pg_temp.as_user('00000000-0000-0000-0000-0000005100c1');
select public.platform_own_model_move(:'r2', 'rejected');
select pg_temp.denied(format($f$select public.platform_export_training_dataset(%L, 'train')$f$, :'r2'), 'a rejected request cannot be exported', 'P0001');
reset role;
select pg_temp.check((select count(*) = 0 from public.own_model_exports where request_id = :'r2'), 'a refused export writes no audit row');
-- a customer who deleted the dataset leaves nothing to export
update public.own_model_requests set status = 'quoted', train_price_usd = 1, input_price_per_1m = 1, output_price_per_1m = 1 where id = :'r2';
delete from public.datasets where id = :'ods';
select pg_temp.as_user('00000000-0000-0000-0000-0000005100c1');
select pg_temp.denied(format($f$select public.platform_export_training_dataset(%L, 'train')$f$, :'r2'), 'a deleted dataset cannot be exported', 'P0002');
select pg_temp.check((select (g ->> 'dataset_available')::boolean is false and g -> 'preview' -> 'train' = '[]'::jsonb from (select public.platform_get_own_model(:'r2') g) x), 'the detail copes with a deleted dataset');
reset role;
do $$ begin raise notice 'F10a OPERATOR QUEUE TESTS PASSED'; end $$;
rollback;
