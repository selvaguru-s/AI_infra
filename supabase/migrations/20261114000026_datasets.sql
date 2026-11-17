-- Module 3.8a: datasets for evaluation (module 3.9). A dataset is a named, versioned set of test cases (input messages plus the
-- answer we had and the answer we expect). Items come from sampled production logs or an uploaded file (3.8b).
--   - a dataset becomes FROZEN the first time an evaluation uses it (3.9): a frozen dataset and its items never change, so
--     scores stay comparable. "New version" makes an editable copy under the next version number.
--   - writers: owners, admins and developers; analysts read (same as prompts and agents).

create function private.valid_dataset_messages(m jsonb) returns boolean language sql immutable set search_path = '' as $$
  select jsonb_typeof(m) = 'array' and jsonb_array_length(m) between 1 and 200 and pg_column_size(m) <= 400000
     and not exists (
       select 1 from jsonb_array_elements(m) e
       where jsonb_typeof(e) <> 'object' or e ->> 'role' is null or e ->> 'role' not in ('system', 'developer', 'user', 'assistant', 'tool'))
$$;

create table public.datasets (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  project_id  uuid not null references public.projects(id) on delete cascade,
  name        text not null check (length(btrim(name)) between 1 and 100),
  version     int not null default 1 check (version >= 1),
  parent_id   uuid references public.datasets(id) on delete set null,   -- the version this one was copied from
  -- how the items were chosen: {"kind":"logs","model":..,"tag":..,"from":..,"to":..,"status":..,"feedback":..,"size":..,"seed":..} or {"kind":"upload"}
  source      jsonb not null default '{}' check (jsonb_typeof(source) = 'object' and pg_column_size(source) <= 4096),
  size        int not null default 0 check (size >= 0),                 -- number of items (kept by a trigger)
  frozen      boolean not null default false,
  frozen_at   timestamptz,
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (project_id, name, version)
);
create index datasets_org on public.datasets (org_id);

create table public.dataset_items (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references public.orgs(id) on delete cascade,
  dataset_id        uuid not null references public.datasets(id) on delete cascade,
  input_messages    jsonb not null check (private.valid_dataset_messages(input_messages)),
  original_answer   text check (length(original_answer) <= 100000),     -- what the model answered in production (null for uploads)
  expected_answer   text check (length(expected_answer) <= 100000),     -- the answer we want (optional)
  label             text check (length(label) <= 100),                  -- free tag, e.g. "refund"
  included          boolean not null default true,                      -- excluded items stay in the dataset but are skipped by evaluations
  source_request_id text check (length(source_request_id) <= 64),       -- the logged request it was sampled from
  created_at        timestamptz not null default now()
);
create index dataset_items_dataset on public.dataset_items (dataset_id);
create index dataset_items_org on public.dataset_items (org_id);

-- ---------------------------------------------------------------- guards
create function private.datasets_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'datasets' then
    if tg_op = 'INSERT' then
      if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
        raise exception 'project belongs to another organization' using errcode = '23514';
      end if;
      if new.parent_id is not null and not exists (select 1 from public.datasets d where d.id = new.parent_id and d.org_id = new.org_id) then
        raise exception 'parent dataset belongs to another organization' using errcode = '23514';
      end if;
      if new.frozen then new.frozen_at := coalesce(new.frozen_at, now()); end if;
    else
      if new.org_id <> old.org_id or new.project_id <> old.project_id or new.version <> old.version then
        raise exception 'org, project and version cannot change' using errcode = '42501';
      end if;
      if old.frozen and (new.name is distinct from old.name or new.source is distinct from old.source or new.frozen is distinct from old.frozen) then
        raise exception 'a frozen dataset cannot change: make a new version' using errcode = '23514';
      end if;
      if new.frozen and not old.frozen then new.frozen_at := now(); end if;
      new.updated_at := now();
    end if;
  else -- dataset_items
    if tg_op = 'INSERT' then
      if not exists (select 1 from public.datasets d where d.id = new.dataset_id and d.org_id = new.org_id) then
        raise exception 'dataset belongs to another organization' using errcode = '23514';
      end if;
    elsif tg_op = 'UPDATE' and (new.org_id <> old.org_id or new.dataset_id <> old.dataset_id) then
      raise exception 'org and dataset cannot change' using errcode = '42501';
    end if;
    -- a frozen dataset never changes (rows go away only with their dataset: the parent is already gone then)
    if exists (select 1 from public.datasets d where d.id = case when tg_op = 'INSERT' then new.dataset_id else old.dataset_id end and d.frozen) then
      raise exception 'this dataset is frozen: make a new version to change it' using errcode = '23514';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
revoke all on function private.datasets_guard() from public, anon, authenticated;
create trigger datasets_guard before insert or update on public.datasets for each row execute function private.datasets_guard();
create trigger dataset_items_guard before insert or update or delete on public.dataset_items for each row execute function private.datasets_guard();

-- keep datasets.size equal to the number of items (also when a whole frozen dataset is copied: the copy is not frozen)
create function private.datasets_size() returns trigger language plpgsql security definer set search_path = '' as $$
declare d uuid := case when tg_op = 'DELETE' then old.dataset_id else new.dataset_id end;
begin
  update public.datasets set size = (select count(*) from public.dataset_items where dataset_id = d) where id = d;
  return null;
end $$;
revoke all on function private.datasets_size() from public, anon, authenticated;
create trigger dataset_items_size after insert or delete on public.dataset_items for each row execute function private.datasets_size();

-- ---------------------------------------------------------------- new version (an editable copy under the next number)
create function public.dataset_new_version(p_dataset uuid) returns uuid language plpgsql security invoker set search_path = '' as $$
declare src public.datasets; new_id uuid;
begin
  select * into src from public.datasets where id = p_dataset; -- RLS: only a dataset this user can see
  if not found then raise exception 'dataset not found' using errcode = 'P0002'; end if;
  insert into public.datasets (org_id, project_id, name, version, parent_id, source)
  values (src.org_id, src.project_id, src.name,
          (select max(version) + 1 from public.datasets where project_id = src.project_id and name = src.name), src.id, src.source)
  returning id into new_id;
  insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, label, included, source_request_id)
  select org_id, new_id, input_messages, original_answer, expected_answer, label, included, source_request_id from public.dataset_items where dataset_id = src.id;
  return new_id;
end $$;
revoke all on function public.dataset_new_version(uuid) from public, anon;
grant execute on function public.dataset_new_version(uuid) to authenticated;

-- ---------------------------------------------------------------- RLS
alter table public.datasets enable row level security;       alter table public.datasets force row level security;
alter table public.dataset_items enable row level security;  alter table public.dataset_items force row level security;
revoke all on public.datasets, public.dataset_items from anon, authenticated;
grant select, insert, update, delete on public.datasets, public.dataset_items to authenticated;

create policy datasets_select on public.datasets for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy datasets_insert on public.datasets for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy datasets_update on public.datasets for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy datasets_delete on public.datasets for delete to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer']));

create policy dataset_items_select on public.dataset_items for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy dataset_items_insert on public.dataset_items for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy dataset_items_update on public.dataset_items for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy dataset_items_delete on public.dataset_items for delete to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer']));

create trigger datasets_audit after insert or update or delete on public.datasets for each row execute function private.audit_row();
