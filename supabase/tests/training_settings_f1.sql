-- Module F1 test: the training-data collection switch (default off, terms version, roles, consent log, tenant isolation). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004100a1', 'ts-owner@t.test'), ('00000000-0000-0000-0000-0000004100b1', 'ts-other@t.test'),
  ('00000000-0000-0000-0000-0000004100a2', 'ts-analyst@t.test'), ('00000000-0000-0000-0000-0000004100a3', 'ts-dev@t.test'), ('00000000-0000-0000-0000-0000004100a4', 'ts-admin@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000004100a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000004100b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in
  ('00000000-0000-0000-0000-0000004100a2', '00000000-0000-0000-0000-0000004100a3', '00000000-0000-0000-0000-0000004100a4'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000004100a2', 'analyst'),
  (:'org', '00000000-0000-0000-0000-0000004100a3', 'developer'), (:'org', '00000000-0000-0000-0000-0000004100a4', 'admin');
insert into public.projects (org_id, name) values (:'org', 'ts-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ts-other-proj') returning id as other_proj \gset

-- off by default: no row at all
select pg_temp.check(not exists (select 1 from public.project_training_settings where project_id = :'proj'), 'a new project has no row (collection is off)');
select pg_temp.check(public.training_terms_version() = 1, 'the current terms version is 1');

-- the owner switches it on
select pg_temp.as_user('00000000-0000-0000-0000-0000004100a1');
select pg_temp.denied(format($f$select public.set_training_collection(%L, true, 0)$f$, :'proj'), 'ON with a wrong terms version is refused', '22023');
select pg_temp.denied(format($f$select public.set_training_collection(%L, true, null)$f$, :'proj'), 'ON without a terms version is refused', '22023');
select pg_temp.denied(format($f$select public.set_training_collection(%L, null, 1)$f$, :'proj'), 'on/off is required', '22023');
select pg_temp.check(not exists (select 1 from public.project_training_settings where project_id = :'proj'), 'refused calls leave nothing behind');
select public.set_training_collection(:'proj', false, 1);
select pg_temp.check(not exists (select 1 from public.training_consents where project_id = :'proj'), 'OFF on a project that never was on logs nothing');
select public.set_training_collection(:'proj', true, 1);
select pg_temp.check((select collect and accepted_terms_version = 1 and accepted_by = '00000000-0000-0000-0000-0000004100a1' and accepted_at is not null
                      from public.project_training_settings where project_id = :'proj'), 'ON records the terms version, who and when');
select public.set_training_collection(:'proj', true, 1);
select pg_temp.check((select count(*) from public.training_consents where project_id = :'proj') = 1, 'ON twice logs one change');
select public.set_training_collection(:'proj', false, 1);
select pg_temp.check((select not collect and accepted_terms_version = 1 from public.project_training_settings where project_id = :'proj'), 'OFF keeps the last acceptance on the row');
select pg_temp.check((select count(*) = 2 and bool_and(changed_by = '00000000-0000-0000-0000-0000004100a1') from public.training_consents where project_id = :'proj'), 'the log has one line per real change, with the user');
select pg_temp.check((select array_agg(collect order by id) = array[true, false] from public.training_consents where project_id = :'proj'), 'the log keeps the order on, off');

-- nobody writes the tables directly
select pg_temp.denied(format($f$update public.project_training_settings set collect = true where project_id = %L$f$, :'proj'), 'no direct update of the switch');
select pg_temp.denied(format($f$insert into public.project_training_settings (project_id, org_id, collect, accepted_terms_version, accepted_at) values (%L, %L, true, 1, now())$f$, :'other_proj', :'org'), 'no direct insert');
select pg_temp.denied(format($f$insert into public.training_consents (org_id, project_id, collect, terms_version) values (%L, %L, true, 1)$f$, :'org', :'proj'), 'no direct insert in the log');
select pg_temp.denied(format($f$delete from public.training_consents where project_id = %L$f$, :'proj'), 'the log cannot be deleted by a member');
select pg_temp.denied(format($f$select public.set_training_collection(%L, true, 1)$f$, :'other_proj'), 'the owner cannot switch another org''s project');
reset role;

-- admin may, developer and analyst may not
select pg_temp.as_user('00000000-0000-0000-0000-0000004100a4');
select public.set_training_collection(:'proj', true, 1);
select pg_temp.check((select collect from public.project_training_settings where project_id = :'proj'), 'an admin can switch it on');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004100a3');
select pg_temp.denied(format($f$select public.set_training_collection(%L, false, 1)$f$, :'proj'), 'a developer cannot change it');
select pg_temp.check((select collect from public.project_training_settings where project_id = :'proj'), 'a developer can read it');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004100a2');
select pg_temp.denied(format($f$select public.set_training_collection(%L, false, 1)$f$, :'proj'), 'an analyst cannot change it');
select pg_temp.check((select count(*) = 3 from public.training_consents where project_id = :'proj'), 'an analyst can read the log');
reset role;

-- another tenant sees and changes nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000004100b1');
select pg_temp.check(not exists (select 1 from public.project_training_settings where project_id = :'proj'), 'another org cannot read the switch');
select pg_temp.check(not exists (select 1 from public.training_consents where project_id = :'proj'), 'another org cannot read the log');
select pg_temp.denied(format($f$select public.set_training_collection(%L, false, 1)$f$, :'proj'), 'another org cannot change it');
reset role;

-- the log is append-only even for the table owner; deleting the project (cascade) is still possible
select pg_temp.denied(format($f$update public.training_consents set collect = false where project_id = %L$f$, :'proj'), 'the log cannot be updated', 'P0001');
select pg_temp.denied(format($f$delete from public.training_consents where project_id = %L$f$, :'proj'), 'the log cannot be deleted row by row', 'P0001');
delete from public.projects where id = :'proj';
select pg_temp.check(not exists (select 1 from public.training_consents where project_id = :'proj'), 'deleting the project removes its settings and log');

do $$ begin raise notice 'F1 TRAINING SETTINGS TESTS PASSED'; end $$;
rollback;
