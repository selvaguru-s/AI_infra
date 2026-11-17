-- Module 3.8a test: datasets and items (roles, frozen datasets, new version copy, size counter, same-org guards). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003800a1', 'ds-owner@t.test'), ('00000000-0000-0000-0000-0000003800b1', 'ds-other@t.test'),
  ('00000000-0000-0000-0000-0000003800a2', 'ds-analyst@t.test'), ('00000000-0000-0000-0000-0000003800a3', 'ds-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003800a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003800b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000003800a2', '00000000-0000-0000-0000-0000003800a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000003800a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000003800a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'ds-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ds-other-proj') returning id as other_proj \gset
insert into public.datasets (org_id, project_id, name) values (:'other', :'other_proj', 'theirs') returning id as other_ds \gset

-- a developer samples a dataset
select pg_temp.as_user('00000000-0000-0000-0000-0000003800a3');
insert into public.datasets (org_id, project_id, name, source) values (:'org', :'proj', 'refunds', '{"kind":"logs","model":"gpt-5-mini","size":3}') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, source_request_id)
  select :'org', :'ds', ('[{"role":"user","content":"question ' || g || '"}]')::jsonb, 'answer ' || g, 'req_' || lpad(g::text, 24, '0') from generate_series(1, 3) g;
select pg_temp.check((select size from public.datasets where id = :'ds') = 3, 'size follows the number of items');
select pg_temp.check((select version = 1 and not frozen and created_by = '00000000-0000-0000-0000-0000003800a3' from public.datasets where id = :'ds'), 'version 1, not frozen, created_by is the user');
update public.dataset_items set expected_answer = 'better', label = 'refund', included = false where dataset_id = :'ds' and original_answer = 'answer 1';
select pg_temp.check((select count(*) from public.dataset_items where dataset_id = :'ds' and not included) = 1, 'items can be edited and excluded while the dataset is open');
delete from public.dataset_items where dataset_id = :'ds' and original_answer = 'answer 3';
select pg_temp.check((select size from public.datasets where id = :'ds') = 2, 'size follows deletes');
insert into public.dataset_items (org_id, dataset_id, input_messages) values (:'org', :'ds', '[{"role":"user","content":"restored"}]');
select pg_temp.check((select size from public.datasets where id = :'ds') = 3, 'and inserts');

-- validation
select pg_temp.denied(format($f$insert into public.datasets (org_id, project_id, name) values (%L, %L, '   ')$f$, :'org', :'proj'), 'a name is required', '23514');
select pg_temp.denied(format($f$insert into public.datasets (org_id, project_id, name) values (%L, %L, 'refunds')$f$, :'org', :'proj'), 'name + version is unique per project', '23505');
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages) values (%L, %L, '[]')$f$, :'org', :'ds'), 'an item needs messages', '23514');
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages) values (%L, %L, '[{"role":"alien","content":"x"}]')$f$, :'org', :'ds'), 'roles are checked', '23514');
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages) values (%L, %L, '"text"')$f$, :'org', :'ds'), 'messages must be a list', '23514');

-- same-org guards
select pg_temp.denied(format($f$insert into public.datasets (org_id, project_id, name) values (%L, %L, 'sneaky')$f$, :'org', :'other_proj'), 'a dataset cannot live in another org''s project', '23514');
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages) values (%L, %L, '[{"role":"user","content":"x"}]')$f$, :'org', :'other_ds'), 'no item in another org''s dataset', '23514');
select pg_temp.denied(format($f$update public.datasets set org_id = %L where id = %L$f$, :'other', :'ds'), 'a dataset cannot move to another org');
select pg_temp.denied(format($f$update public.datasets set version = 9 where id = %L$f$, :'ds'), 'the version number cannot be edited', '42501');
reset role;

-- freezing (what the first evaluation does)
select pg_temp.as_user('00000000-0000-0000-0000-0000003800a3');
update public.datasets set frozen = true where id = :'ds';
select pg_temp.check((select frozen and frozen_at is not null from public.datasets where id = :'ds'), 'a dataset can be frozen and records when');
select pg_temp.denied(format($f$update public.dataset_items set label = 'x' where dataset_id = %L$f$, :'ds'), 'a frozen dataset''s items cannot be edited', '23514');
select pg_temp.denied(format($f$delete from public.dataset_items where dataset_id = %L$f$, :'ds'), 'or deleted', '23514');
select pg_temp.denied(format($f$insert into public.dataset_items (org_id, dataset_id, input_messages) values (%L, %L, '[{"role":"user","content":"x"}]')$f$, :'org', :'ds'), 'or added to', '23514');
select pg_temp.denied(format($f$update public.datasets set name = 'renamed' where id = %L$f$, :'ds'), 'a frozen dataset cannot be renamed', '23514');
select pg_temp.denied(format($f$update public.datasets set frozen = false where id = %L$f$, :'ds'), 'and cannot be unfrozen', '23514');

-- a new version is an editable copy
select public.dataset_new_version(:'ds') as ds2 \gset
select pg_temp.check((select version = 2 and not frozen and parent_id = :'ds' and name = 'refunds' and size = 3 from public.datasets where id = :'ds2'), 'new version: next number, not frozen, parent set, items copied');
select pg_temp.check((select count(*) from public.dataset_items where dataset_id = :'ds2' and expected_answer = 'better' and label = 'refund' and not included) = 1, 'the copy keeps expected answers, labels and exclusions');
update public.dataset_items set label = 'changed' where dataset_id = :'ds2';
select pg_temp.check((select count(*) from public.dataset_items where dataset_id = :'ds' and label = 'changed') = 0, 'editing the copy leaves the frozen original alone');
select public.dataset_new_version(:'ds') as ds3 \gset
select pg_temp.check((select version = 3 from public.datasets where id = :'ds3'), 'versions keep counting');
select pg_temp.denied(format($f$select public.dataset_new_version(%L)$f$, :'other_ds'), 'a new version of another org''s dataset is refused', 'P0002');
reset role;

-- analysts read, never write
select pg_temp.as_user('00000000-0000-0000-0000-0000003800a2');
select pg_temp.check((select count(*) from public.datasets where org_id = :'org') = 3 and (select count(*) from public.dataset_items where org_id = :'org') = 9, 'an analyst reads datasets and items');
select pg_temp.denied(format($f$insert into public.datasets (org_id, project_id, name) values (%L, %L, 'nope')$f$, :'org', :'proj'), 'an analyst cannot add datasets');
select pg_temp.denied(format($f$select public.dataset_new_version(%L)$f$, :'ds2'), 'an analyst cannot make a new version');
update public.dataset_items set label = 'analyst' where dataset_id = :'ds2';
reset role;
select pg_temp.check((select count(*) from public.dataset_items where label = 'analyst') = 0, 'an analyst''s edit changes nothing');

-- another org sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000003800b1');
select pg_temp.check((select count(*) from public.datasets where org_id = :'org') = 0 and (select count(*) from public.dataset_items where org_id = :'org') = 0, 'another org sees none of it');
select pg_temp.denied(format($f$select public.dataset_new_version(%L)$f$, :'ds2'), 'another org cannot copy a dataset it cannot see', 'P0002');
reset role;

-- audit trail and cascade
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'dataset%') >= 4, 'dataset changes are in the audit log');
delete from public.datasets where id = :'ds';
select pg_temp.check((select count(*) from public.dataset_items where dataset_id = :'ds') = 0 and (select parent_id is null from public.datasets where id = :'ds2'), 'deleting a (frozen) dataset removes its items and leaves its copies standing');
do $$ begin raise notice 'DATASETS 3.8 TESTS PASSED'; end $$;
rollback;
