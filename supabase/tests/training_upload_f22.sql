-- Module F22 test: create_training_upload (roles, validation, held-out split, report) and the purpose guard on datasets.
-- One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004400a1', 'tu-owner@t.test'), ('00000000-0000-0000-0000-0000004400b1', 'tu-other@t.test'),
  ('00000000-0000-0000-0000-0000004400a2', 'tu-analyst@t.test'), ('00000000-0000-0000-0000-0000004400a3', 'tu-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000004400a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000004400b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000004400a2', '00000000-0000-0000-0000-0000004400a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000004400a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000004400a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'tu-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'org', 'tu-proj-2') returning id as proj2 \gset
insert into public.projects (org_id, name) values (:'other', 'tu-other-proj') returning id as other_proj \gset

-- 12 examples, and a short list of 3
select jsonb_agg(jsonb_build_object('input_messages', jsonb_build_array(jsonb_build_object('role', 'user', 'content', 'question ' || i)), 'expected_answer', 'answer ' || i, 'label', 'support')) as items12
  from generate_series(1, 12) i \gset
select jsonb_agg(jsonb_build_object('input_messages', jsonb_build_array(jsonb_build_object('role', 'user', 'content', 'q ' || i)), 'expected_answer', 'a ' || i)) as items3
  from generate_series(1, 3) i \gset

-- a developer can upload
select pg_temp.as_user('00000000-0000-0000-0000-0000004400a3');
select public.create_training_upload(:'proj', 'my-file', 'mine.jsonl', :'items12'::jsonb) as ds \gset
select pg_temp.check((select purpose = 'training' and size = 12 and source ->> 'kind' = 'upload' and source ->> 'file_name' = 'mine.jsonl' and not frozen from public.datasets where id = :'ds'), 'a developer can upload: a training dataset with 12 items, source upload');
select pg_temp.check((select count(*) filter (where held_out) between 1 and 6 and count(*) filter (where not held_out) >= 6 from public.dataset_items where dataset_id = :'ds'), 'a part is held back for testing, most stay for training');
select pg_temp.check((select (report ->> 'read')::int = 12 and (report ->> 'train')::int + (report ->> 'held_out')::int = 12 and (report #>> '{tokens,p95}')::int >= 1 and jsonb_array_length(report -> 'warnings') = 1 from public.datasets where id = :'ds'), 'the report counts add up and carries the unmasked-file warning');
select public.create_training_upload(:'proj', 'small', null, :'items3'::jsonb) as ds3 \gset
select pg_temp.check((select count(*) = 0 from public.dataset_items where dataset_id = :'ds3' and held_out), 'fewer than 10 examples: nothing is held back (same rule as the builder)');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'my-file', null, %L::jsonb)$f$, :'proj', :'items3'), 'the same name in the same project is refused', '23505');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'empty', null, '[]'::jsonb)$f$, :'proj'), 'an empty list is refused', '22023');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'bad', null, '[{"input_messages":[{"role":"user","content":"x"}],"expected_answer":"  "}]'::jsonb)$f$, :'proj'), 'a blank expected answer is refused', '22023');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'bad2', null, '[{"input_messages":[{"role":"wizard","content":"x"}],"expected_answer":"y"}]'::jsonb)$f$, :'proj'), 'a message with an unknown role is refused', '22023');
select pg_temp.check((select count(*) = 0 from public.datasets where name in ('bad', 'bad2', 'empty')), 'a refused upload leaves nothing behind');
-- the wizard accepts it (request_own_model needs a base model; here we only check the dataset is of the right purpose and unfrozen)
select pg_temp.check((select purpose = 'training' and size = 12 from public.datasets where id = :'ds'), 'the uploaded dataset has purpose training');
reset role;

-- other roles and orgs
select pg_temp.as_user('00000000-0000-0000-0000-0000004400a2');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'by-analyst', null, %L::jsonb)$f$, :'proj2', :'items3'), 'an analyst cannot upload');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004400b1');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'by-other', null, %L::jsonb)$f$, :'proj', :'items3'), 'another org cannot upload into this project');
select pg_temp.check((select count(*) = 0 from public.datasets where id = :'ds'), 'another org cannot see the dataset');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004400a3');
select pg_temp.denied(format($f$select public.create_training_upload(%L, 'cross', null, %L::jsonb)$f$, :'other_proj', :'items3'), 'a developer cannot upload into another org''s project');

-- the purpose guard: signed-in users cannot make a training dataset by hand
select pg_temp.denied(format($f$insert into public.datasets (org_id, project_id, name, purpose) values (%L, %L, 'sneaky', 'training')$f$, :'org', :'proj'), 'a developer cannot insert a training dataset directly');
insert into public.datasets (org_id, project_id, name) values (:'org', :'proj', 'eval-one') returning id as ev \gset
select pg_temp.denied(format($f$update public.datasets set purpose = 'training' where id = %L$f$, :'ev'), 'a developer cannot turn an eval dataset into a training one');
select pg_temp.denied(format($f$update public.datasets set purpose = 'eval' where id = %L$f$, :'ds'), 'a developer cannot turn a training dataset into an eval one');
select pg_temp.check((select count(*) = 1 from public.datasets where id = :'ev' and purpose = 'eval'), 'an ordinary eval dataset is still created and read as before');
select public.dataset_new_version(:'ds') as ds_v2 \gset
select pg_temp.check((select purpose = 'training' and version = 2 and parent_id = :'ds' from public.datasets where id = :'ds_v2'), 'a new version of a training dataset stays a training dataset');
select pg_temp.check((select count(*) = 12 from public.dataset_items where dataset_id = :'ds_v2'), 'the new version copies the items');
reset role;

-- the service role (the builder worker) can still make training datasets
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj2', 'built-by-worker', 'training');
select pg_temp.check((select count(*) = 1 from public.datasets where name = 'built-by-worker' and purpose = 'training'), 'the service role can still insert a training dataset');
reset role;

do $$ begin raise notice 'F22 TRAINING UPLOAD TESTS PASSED'; end $$;
rollback;
