-- Module F5 test: dataset_builds (roles, RLS, insert rules, claim function), the new dataset columns, held_out copied by a new version,
-- and datasets.size kept by the statement-level triggers. One transaction, rolled back.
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
create function pg_temp.denied(q text, msg text, state text default '42501') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004300a1', 'db-owner@t.test'), ('00000000-0000-0000-0000-0000004300b1', 'db-other@t.test'),
  ('00000000-0000-0000-0000-0000004300a2', 'db-analyst@t.test'), ('00000000-0000-0000-0000-0000004300a3', 'db-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000004300a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000004300b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000004300a2', '00000000-0000-0000-0000-0000004300a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000004300a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000004300a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'db-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'db-other-proj') returning id as other_proj \gset

-- a developer queues a build; analysts only read
select pg_temp.as_user('00000000-0000-0000-0000-0000004300a3');
insert into public.dataset_builds (org_id, project_id, name, params) values (:'org', :'proj', 'support', '{"max_items":100}') returning id as b1 \gset
select pg_temp.check((select status = 'queued' and created_by = '00000000-0000-0000-0000-0000004300a3' and report is null from public.dataset_builds where id = :'b1'), 'a developer can queue a build (status queued, created_by is the user)');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, status) values (%L, %L, 'x', 'done')$f$, :'org', :'proj'), 'a new build must be queued', '42501');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name, report) values (%L, %L, 'x', '{}')$f$, :'org', :'proj'), 'a new build cannot carry a report', '42501');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name) values (%L, %L, '  ')$f$, :'org', :'proj'), 'a name is required', '23514');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name) values (%L, %L, 'sneaky')$f$, :'org', :'other_proj'), 'a build cannot use another org''s project', '23514');
select pg_temp.denied(format($f$update public.dataset_builds set status = 'done' where id = %L$f$, :'b1'), 'a member cannot update a build');
delete from public.dataset_builds where id = :'b1';
select pg_temp.check((select count(*) from public.dataset_builds where id = :'b1') = 1, 'a queued build cannot be deleted by a member (RLS hides it from delete)');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004300a2');
select pg_temp.check((select count(*) from public.dataset_builds where id = :'b1') = 1, 'an analyst can read builds');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name) values (%L, %L, 'x')$f$, :'org', :'proj'), 'an analyst cannot queue a build');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004300b1');
select pg_temp.check((select count(*) from public.dataset_builds where org_id = :'org') = 0, 'another org sees no builds');
select pg_temp.denied(format($f$insert into public.dataset_builds (org_id, project_id, name) values (%L, %L, 'x')$f$, :'org', :'proj'), 'another org cannot queue one');
reset role;

-- the claim function: service role only, oldest first, one running build per org, crash recovery
select pg_temp.as_user('00000000-0000-0000-0000-0000004300a3');
select pg_temp.denied($f$select * from public.dataset_build_claim('w1')$f$, 'a member cannot claim builds');
reset role;
insert into public.dataset_builds (org_id, project_id, name, created_at) values (:'org', :'proj', 'second', now() + interval '1 second') returning id as b2 \gset
set local role service_role;
select pg_temp.check((select id = :'b1' and status = 'running' and worker = 'w1' and started_at is not null and heartbeat_at is not null from public.dataset_build_claim('w1')), 'the oldest queued build is claimed and marked running');
select pg_temp.check((select count(*) = 0 from public.dataset_build_claim('w2')), 'the same org has only one running build at a time');
reset role;
update public.dataset_builds set heartbeat_at = now() - interval '10 minutes' where id = :'b1';
set local role service_role;
select pg_temp.check((select id = :'b1' and worker = 'w2' from public.dataset_build_claim('w2')), 'a build whose worker stopped heartbeating is taken over');
reset role;
update public.dataset_builds set status = 'done', finished_at = now() where id in (:'b1', :'b2');
select pg_temp.as_user('00000000-0000-0000-0000-0000004300a3');
delete from public.dataset_builds where id = :'b2';
select pg_temp.check((select count(*) from public.dataset_builds where id = :'b2') = 0, 'a finished build can be deleted by a member');
reset role;

-- datasets: purpose, report, held_out
select pg_temp.as_user('00000000-0000-0000-0000-0000004300a3');
-- F22: only the builder (service role) or a training upload makes training datasets, so this fixture row is seeded as the service role
reset role; select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'train-set', 'training') returning id as ds \gset
reset role; select pg_temp.as_user('00000000-0000-0000-0000-0000004300a3');
select pg_temp.denied(format($f$insert into public.datasets (org_id, project_id, name, purpose) values (%L, %L, 'bad', 'other')$f$, :'org', :'proj'), 'purpose is eval or training', '23514');
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, held_out)
  select :'org', :'ds', '[{"role":"user","content":"q"}]'::jsonb, 'a' || g, 'a' || g, g > 3 from generate_series(1, 5) g;
select pg_temp.check((select size = 5 from public.datasets where id = :'ds'), 'size is right after a bulk insert (statement-level trigger)');
update public.datasets set report = '{"in": 9}' where id = :'ds';
select pg_temp.check((select report ->> 'in' = '9' from public.datasets where id = :'ds'), 'a report can be stored on a dataset');
select pg_temp.denied(format($f$update public.datasets set report = '[1]' where id = %L$f$, :'ds'), 'the report must be an object', '23514');
delete from public.dataset_items where dataset_id = :'ds' and original_answer in ('a1', 'a2');
select pg_temp.check((select size = 3 from public.datasets where id = :'ds'), 'size follows a bulk delete');
select public.dataset_new_version(:'ds') as v2 \gset
select pg_temp.check((select version = 2 and purpose = 'training' and parent_id = :'ds' and report is null and size = 3 from public.datasets where id = :'v2'), 'a new version is a training dataset, has the parent, and starts without a stale report');
select pg_temp.check((select count(*) filter (where held_out) = 2 and count(*) = 3 from public.dataset_items where dataset_id = :'v2'), 'a new version keeps the held-out split (2 of 3)');
reset role;

do $$ begin raise notice 'F5 DATASET BUILDS TESTS PASSED'; end $$;
rollback;
