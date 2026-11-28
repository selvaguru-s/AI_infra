-- Module F22 (Phase 5): a person's own file as a TRAINING dataset, and a guard on datasets.purpose.
--   * public.create_training_upload(project, name, file_name, items): owner/admin/developer of the project. Makes a purpose='training'
--     dataset from the items (each {input_messages, expected_answer, label?}), holds back about 10% for testing, writes the same kind
--     of health report the builder writes, and adds the warning that the gateway did not mask an uploaded file.
--   * Until now a developer could insert or update a dataset with purpose='training' through the API and so skip the builder. The
--     guard below refuses that for signed-in users. It allows: the service role (the builder worker), create_training_upload (it sets a
--     transaction-local marker naming the project), and a new version copied from a training dataset (dataset_new_version, invoker).

create or replace function private.datasets_purpose_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(auth.role(), '') <> 'authenticated' then return new; end if;                -- service role, or direct SQL by the owner
  if tg_op = 'INSERT' then
    if new.purpose <> 'training' then return new; end if;
    if current_setting('private.training_upload', true) = new.project_id::text then return new; end if;
    if new.parent_id is not null and exists (select 1 from public.datasets p where p.id = new.parent_id and p.org_id = new.org_id and p.purpose = 'training') then return new; end if;
    raise exception 'training datasets are made by the dataset builder or a training upload' using errcode = '42501';
  end if;
  if new.purpose is distinct from old.purpose then
    raise exception 'the purpose of a dataset cannot change' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function private.datasets_purpose_guard() from public, anon, authenticated;
create trigger datasets_purpose_guard before insert or update on public.datasets for each row execute function private.datasets_purpose_guard();

-- ---------------------------------------------------------------- the upload
create function private.create_training_upload(p_project uuid, p_name text, p_file_name text, p_items jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  proj public.projects; ds uuid; n int; held int; toks int[]; r jsonb;
begin
  select * into proj from public.projects where id = p_project;
  if not found or not private.has_role(proj.org_id, array['owner', 'admin', 'developer']) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_name is null or length(btrim(p_name)) not between 1 and 100 then raise exception 'name: 1 to 100 characters' using errcode = '22023'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then raise exception 'items must be a list' using errcode = '22023'; end if;
  n := jsonb_array_length(p_items);
  if n < 1 or n > 5000 then raise exception 'a training file has 1 to 5000 examples' using errcode = '22023'; end if;
  if exists (select 1 from jsonb_array_elements(p_items) e
              where jsonb_typeof(e) <> 'object' or coalesce(btrim(e ->> 'expected_answer'), '') = '' or length(e ->> 'expected_answer') > 100000
                 or not private.valid_dataset_messages(e -> 'input_messages')) then
    raise exception 'every example needs input_messages and a non-empty expected_answer' using errcode = '22023';
  end if;

  perform set_config('private.training_upload', p_project::text, true);
  insert into public.datasets (org_id, project_id, name, source, purpose)
  values (proj.org_id, p_project, btrim(p_name), jsonb_build_object('kind', 'upload', 'file_name', left(coalesce(p_file_name, ''), 200)), 'training')
  returning id into ds;
  perform set_config('private.training_upload', '', true);                                 -- the marker only covers this one insert

  -- about 10% held back by a stable hash of the line number; with 10 or more examples at least one is held back
  with src as (select e.value as v, e.o, abs(hashtext('upload-' || e.o)) as h from jsonb_array_elements(p_items) with ordinality e(value, o)),
       first_h as (select o from src order by h, o limit 1)
  insert into public.dataset_items (org_id, dataset_id, input_messages, expected_answer, label, held_out)
  select proj.org_id, ds, v -> 'input_messages', v ->> 'expected_answer', nullif(left(v ->> 'label', 100), ''),
         (n >= 10 and (h % 10 = 0 or o = (select o from first_h)))
    from src order by o;
  select count(*) into held from public.dataset_items where dataset_id = ds and held_out;

  select array_agg(t order by t) into toks
    from (select ((length(i.input_messages::text) + length(i.expected_answer)) / 4)::int as t from public.dataset_items i where i.dataset_id = ds) s;
  r := jsonb_build_object('read', n, 'kept', n, 'train', n - held, 'held_out', held, 'removed', '{}'::jsonb,
    'tokens', jsonb_build_object('p50', toks[greatest(1, (array_length(toks, 1) * 50 + 99) / 100)], 'p95', toks[greatest(1, (array_length(toks, 1) * 95 + 99) / 100)],
                                 'total', (select coalesce(sum(t), 0) from unnest(toks) t)),
    'use_cases', '{}'::jsonb, 'models', '{}'::jsonb, 'avg_score', null, 'scored', 0,
    'warnings', jsonb_build_array('Uploaded by you. The gateway did not mask personal data in this file: check it before you send the request.'));
  update public.datasets set report = r where id = ds;
  return ds;
end $$;
revoke all on function private.create_training_upload(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function private.create_training_upload(uuid, text, text, jsonb) to authenticated;

create function public.create_training_upload(p_project uuid, p_name text, p_file_name text, p_items jsonb) returns uuid
language sql security invoker set search_path = '' as $$ select private.create_training_upload(p_project, p_name, p_file_name, p_items) $$;
revoke all on function public.create_training_upload(uuid, text, text, jsonb) from public, anon;
grant execute on function public.create_training_upload(uuid, text, text, jsonb) to authenticated;
