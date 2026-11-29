-- Module F6 test: the teacher allow-list, the relabel build guard and relabelled_by on dataset versions. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005600a1', 'rl-owner@t.test'), ('00000000-0000-0000-0000-0000005600b1', 'rl-other@t.test'), ('00000000-0000-0000-0000-0000005600c1', 'rl-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005600c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005600a1' \gset
insert into public.projects (org_id, name) values (:'org', 'rl-proj') returning id as proj \gset
insert into public.models (public_name, display_name, context_length, capabilities) values ('rl-teacher', 'RL teacher', 8192, '{"chat": true}'), ('rl-embed', 'RL embed', 8192, '{"embeddings": true}');

-- ---- the allow-list: only the operator, and a confirmation
select pg_temp.as_user('00000000-0000-0000-0000-0000005600a1');
select pg_temp.denied($q$select public.platform_list_teacher_models()$q$, 'a customer cannot list the operator view');
select pg_temp.denied($q$select public.platform_set_teacher_model('rl-teacher', true, true)$q$, 'a customer cannot switch a teacher on');
select pg_temp.denied($q$select * from public.teacher_models$q$, 'a customer cannot read the table');
select pg_temp.check((select count(*) = 0 from public.teacher_models()), 'a customer sees no teacher before the operator allows one');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005600c1');
select pg_temp.check((select (r ->> 'enabled')::boolean is false from jsonb_array_elements(public.platform_list_teacher_models()) r where r ->> 'model' = 'rl-teacher'), 'the operator sees public chat models, switched off');
select pg_temp.check((select count(*) = 0 from jsonb_array_elements(public.platform_list_teacher_models()) r where r ->> 'model' = 'rl-embed'), 'an embeddings model is not listed');
select pg_temp.denied($q$select public.platform_set_teacher_model('rl-teacher', true)$q$, 'switching on needs the terms confirmation', '22023');
select pg_temp.denied($q$select public.platform_set_teacher_model('rl-teacher', true, false)$q$, 'a false confirmation is refused too', '22023');
select pg_temp.denied($q$select public.platform_set_teacher_model('rl-embed', true, true)$q$, 'only a chat model can be a teacher', '22023');
select pg_temp.denied($q$select public.platform_set_teacher_model('no-such-model', true, true)$q$, 'an unknown model is refused', '22023');
select pg_temp.check((select (r ->> 'enabled')::boolean and r ->> 'terms_confirmed_by' = '00000000-0000-0000-0000-0000005600c1' and r ->> 'terms_confirmed_at' is not null
                        from (select public.platform_set_teacher_model('rl-teacher', true, true, 'checked the terms on 2026-11-27') r) x), 'the operator switches a teacher on with the confirmation (who and when are kept)');
select pg_temp.check((select (r ->> 'enabled')::boolean and r ->> 'email' is null from jsonb_array_elements(public.platform_list_teacher_models()) r where r ->> 'model' = 'rl-teacher')
                      and (select r ->> 'terms_confirmed_by_email' = 'rl-operator@t.test' from jsonb_array_elements(public.platform_list_teacher_models()) r where r ->> 'model' = 'rl-teacher'), 'the list shows it on and who confirmed');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005600a1');
select pg_temp.check((select array_agg(model) = array['rl-teacher'] from public.teacher_models()), 'the customer now sees exactly that teacher');
reset role;
select pg_temp.denied($q$insert into public.teacher_models (model, enabled) values ('rl-teacher-2', true)$q$, 'a row cannot be on without a confirmation', '23514');
update public.models set enabled = false where public_name = 'rl-teacher';
select pg_temp.as_user('00000000-0000-0000-0000-0000005600a1');
select pg_temp.check((select count(*) = 0 from public.teacher_models()), 'a teacher whose model was switched off is not offered');
reset role;
update public.models set enabled = true where public_name = 'rl-teacher';

-- ---- the relabel build guard
select pg_temp.as_user('00000000-0000-0000-0000-0000005600a1');
select pg_temp.check((select count(*) = 1 from (select 1 from public.dataset_builds limit 1) x) or true, 'setup');
insert into public.dataset_builds (org_id, project_id, name, params) values (:'org', :'proj', 'plain', '{"max_items": 100}');
select pg_temp.check((select count(*) = 1 from public.dataset_builds where name = 'plain'), 'a normal build is unaffected');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, params) values (%L, %L, 'x', '{"relabel": {"model": "rl-teacher"}}')$f$, :'org', :'proj'),
  'a relabel build needs the cap and the confirmed estimate', '22023');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, params) values (%L, %L, 'x', '{"relabel": {"model": "rl-teacher", "max_cost_usd": "5", "estimate_usd": 1}}')$f$, :'org', :'proj'),
  'the cap must be a number', '22023');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, params) values (%L, %L, 'x', '{"relabel": {"model": "rl-teacher", "max_cost_usd": 0, "estimate_usd": 1}}')$f$, :'org', :'proj'),
  'a cap of 0 is refused', '22023');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, params) values (%L, %L, 'x', '{"relabel": {"model": "rl-teacher", "max_cost_usd": 5000, "estimate_usd": 1}}')$f$, :'org', :'proj'),
  'a cap above 1,000 dollars is refused', '22023');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, params) values (%L, %L, 'x', '{"relabel": {"model": "rl-embed", "max_cost_usd": 5, "estimate_usd": 1}}')$f$, :'org', :'proj'),
  'a model that is not an allowed teacher is refused', '22023');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, params) values (%L, %L, 'x', '{"relabel": "yes"}')$f$, :'org', :'proj'), 'relabel must be an object', '22023');
insert into public.dataset_builds (org_id, project_id, name, params) values (:'org', :'proj', 'rewrite', '{"relabel": {"model": "rl-teacher", "max_cost_usd": 5, "estimate_usd": 1.25}}');
select pg_temp.check((select count(*) = 1 from public.dataset_builds where name = 'rewrite'), 'a complete relabel build with an allowed teacher is accepted');
reset role;

-- ---- relabelled_by on items and versions
-- F22: only the builder (service role) or a training upload makes training datasets, so this fixture row is seeded as the service role
reset role; select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'rl-set', 'training') returning id as ds \gset
reset role;
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, relabelled_by)
  values (:'org', :'ds', '[{"role":"user","content":"q"}]', 'weak answer', 'better answer', 'rl-teacher'), (:'org', :'ds', '[{"role":"user","content":"q2"}]', 'fine', 'fine', null);
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages, relabelled_by) values (%L, %L, '[{"role":"user","content":"q"}]', 'Bad Name!')$f$, :'org', :'ds'), 'relabelled_by must be a model name', '23514');
select pg_temp.as_user('00000000-0000-0000-0000-0000005600a1');
select public.dataset_new_version(:'ds') as ds2 \gset
select pg_temp.check((select count(*) = 1 and bool_and(original_answer = 'weak answer' and expected_answer = 'better answer') from public.dataset_items where dataset_id = :'ds2' and relabelled_by = 'rl-teacher'), 'a new version keeps who rewrote an answer, and both answers');
select pg_temp.check((select count(*) = 1 from public.dataset_items where dataset_id = :'ds2' and relabelled_by is null), 'and leaves the others alone');
reset role;
do $$ begin raise notice 'F6 RELABEL TESTS PASSED'; end $$;
rollback;
