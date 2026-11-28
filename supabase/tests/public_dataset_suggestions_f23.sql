-- Module F23 test: the "suggest public datasets" switch (owner/admin write through the function, others refused, default off, no direct writes,
-- turning it on does not touch the collection switch). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004500a1', 'ps-owner@t.test'), ('00000000-0000-0000-0000-0000004500b1', 'ps-other@t.test'),
  ('00000000-0000-0000-0000-0000004500a2', 'ps-analyst@t.test'), ('00000000-0000-0000-0000-0000004500a3', 'ps-dev@t.test'), ('00000000-0000-0000-0000-0000004500a4', 'ps-admin@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000004500a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000004500b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000004500a2', '00000000-0000-0000-0000-0000004500a3', '00000000-0000-0000-0000-0000004500a4'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000004500a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000004500a3', 'developer'), (:'org', '00000000-0000-0000-0000-0000004500a4', 'admin');
insert into public.projects (org_id, name) values (:'org', 'ps-proj') returning id as proj \gset

select pg_temp.as_user('00000000-0000-0000-0000-0000004500a1');
select pg_temp.check((select count(*) = 0 from public.project_training_settings where project_id = :'proj'), 'no row yet: the switch is off by default');
select public.set_public_dataset_suggestions(:'proj', true);
select pg_temp.check((select suggest_public_datasets and not collect from public.project_training_settings where project_id = :'proj'), 'an owner turns suggestions on; collection stays off');
select public.set_public_dataset_suggestions(:'proj', false);
select pg_temp.check((select not suggest_public_datasets from public.project_training_settings where project_id = :'proj'), 'and off again');
select pg_temp.denied(format($f$select public.set_public_dataset_suggestions(%L, null)$f$, :'proj'), 'on or off is required', '22023');
select pg_temp.denied(format($f$update public.project_training_settings set suggest_public_datasets = true where project_id = %L$f$, :'proj'), 'nobody writes the table directly');
select pg_temp.denied(format($f$select public.set_public_dataset_suggestions(%L, true)$f$, '00000000-0000-0000-0000-000000000000'), 'an unknown project gets the same refusal');
-- the collection switch is untouched by this one, and this one survives it
select public.set_training_collection(:'proj', true, 1);
select public.set_public_dataset_suggestions(:'proj', true);
select pg_temp.check((select collect and suggest_public_datasets from public.project_training_settings where project_id = :'proj'), 'both switches live side by side');
select public.set_training_collection(:'proj', false, 1);
select pg_temp.check((select suggest_public_datasets and not collect from public.project_training_settings where project_id = :'proj'), 'turning collection off leaves the suggestion switch alone');
reset role;

select pg_temp.as_user('00000000-0000-0000-0000-0000004500a4');
select public.set_public_dataset_suggestions(:'proj', false);
select pg_temp.check((select not suggest_public_datasets from public.project_training_settings where project_id = :'proj'), 'an admin can change it');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004500a3');
select pg_temp.denied(format($f$select public.set_public_dataset_suggestions(%L, true)$f$, :'proj'), 'a developer cannot change it');
select pg_temp.check((select count(*) = 1 from public.project_training_settings where project_id = :'proj'), 'a developer can read the setting');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004500a2');
select pg_temp.denied(format($f$select public.set_public_dataset_suggestions(%L, true)$f$, :'proj'), 'an analyst cannot change it');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004500b1');
select pg_temp.denied(format($f$select public.set_public_dataset_suggestions(%L, true)$f$, :'proj'), 'another org cannot change it');
select pg_temp.check((select count(*) = 0 from public.project_training_settings where project_id = :'proj'), 'another org cannot read it');
reset role;

do $$ begin raise notice 'F23 PUBLIC DATASET SUGGESTIONS TESTS PASSED'; end $$;
rollback;
