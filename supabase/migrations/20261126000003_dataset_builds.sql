-- Module F5 (Phase 5): the training-dataset builder.
--   * datasets.purpose ('eval' | 'training') and datasets.report (the health report of a build), dataset_items.held_out (the 10% test split).
--   * dataset_builds: one row per requested build. A member (owner, admin, developer) INSERTS a queued row; only the builder worker (service
--     role) claims and updates it, through dataset_build_claim (FOR UPDATE SKIP LOCKED, crash-safe like eval_claim_run).
--   * dataset_new_version copies held_out too (a new version must keep the test split).
--   * datasets.size is now kept by STATEMENT-level triggers: a 20,000-item build recounts once per statement, not once per item.

alter table public.datasets
  add column purpose text not null default 'eval' check (purpose in ('eval', 'training')),
  add column report jsonb check (report is null or (jsonb_typeof(report) = 'object' and pg_column_size(report) <= 65536));
alter table public.dataset_items add column held_out boolean not null default false;

-- ---------------------------------------------------------------- size kept per statement
drop trigger dataset_items_size on public.dataset_items;
drop function private.datasets_size();
create function private.datasets_size_ins() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.datasets d set size = (select count(*) from public.dataset_items i where i.dataset_id = d.id)
   where d.id in (select distinct dataset_id from new_rows);
  return null;
end $$;
create function private.datasets_size_del() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.datasets d set size = (select count(*) from public.dataset_items i where i.dataset_id = d.id)
   where d.id in (select distinct dataset_id from old_rows);
  return null;
end $$;
revoke all on function private.datasets_size_ins(), private.datasets_size_del() from public, anon, authenticated;
create trigger dataset_items_size_ins after insert on public.dataset_items referencing new table as new_rows for each statement execute function private.datasets_size_ins();
create trigger dataset_items_size_del after delete on public.dataset_items referencing old table as old_rows for each statement execute function private.datasets_size_del();

-- ---------------------------------------------------------------- new version keeps held_out
create or replace function public.dataset_new_version(p_dataset uuid) returns uuid language plpgsql security invoker set search_path = '' as $$
declare src public.datasets; new_id uuid;
begin
  select * into src from public.datasets where id = p_dataset; -- RLS: only a dataset this user can see
  if not found then raise exception 'dataset not found' using errcode = 'P0002'; end if;
  insert into public.datasets (org_id, project_id, name, version, parent_id, source, purpose)
  values (src.org_id, src.project_id, src.name,
          (select max(version) + 1 from public.datasets where project_id = src.project_id and name = src.name), src.id, src.source, src.purpose)
  returning id into new_id;
  insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, label, included, source_request_id, held_out)
  select org_id, new_id, input_messages, original_answer, expected_answer, label, included, source_request_id, held_out from public.dataset_items where dataset_id = src.id;
  return new_id;
end $$;

-- ---------------------------------------------------------------- builds
create table public.dataset_builds (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.orgs(id) on delete cascade,
  project_id   uuid not null references public.projects(id) on delete cascade,
  name         text not null check (length(btrim(name)) between 1 and 100),
  -- what to build: {"range":"30d","from":..,"to":..,"model":..,"use_case":..,"api":..,"min_score":0.8,"require_score":false,"drop_thumbs_down":true,
  --   "only_thumbs_up":false,"dedupe":true,"near_dedupe":true,"balance":true,"held_out":true,"max_items":5000}; the worker validates every key
  params       jsonb not null default '{}' check (jsonb_typeof(params) = 'object' and pg_column_size(params) <= 4096),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  worker       text,
  heartbeat_at timestamptz,
  started_at   timestamptz,
  finished_at  timestamptz,
  dataset_id   uuid references public.datasets(id) on delete set null,
  report       jsonb check (report is null or (jsonb_typeof(report) = 'object' and pg_column_size(report) <= 65536)),
  error        text check (length(error) <= 1000),
  created_by   uuid default auth.uid() references auth.users(id) on delete set null,
  created_at   timestamptz not null default now()
);
create index dataset_builds_org on public.dataset_builds (org_id, created_at desc);
create index dataset_builds_queue on public.dataset_builds (created_at) where status in ('queued', 'running');

create function private.dataset_builds_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
      raise exception 'project belongs to another organization' using errcode = '23514';
    end if;
  elsif new.org_id <> old.org_id or new.project_id <> old.project_id then
    raise exception 'org and project cannot change' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function private.dataset_builds_guard() from public, anon, authenticated;
create trigger dataset_builds_guard before insert or update on public.dataset_builds for each row execute function private.dataset_builds_guard();

alter table public.dataset_builds enable row level security;  alter table public.dataset_builds force row level security;
revoke all on public.dataset_builds from anon, authenticated;
grant select, insert, delete on public.dataset_builds to authenticated;
create policy dataset_builds_select on public.dataset_builds for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy dataset_builds_insert on public.dataset_builds for insert to authenticated
  with check (private.has_role(org_id, array['owner', 'admin', 'developer']) and status = 'queued' and dataset_id is null and report is null and error is null and worker is null);
create policy dataset_builds_delete on public.dataset_builds for delete to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer']) and status in ('done', 'failed'));

-- The builder worker claims builds through this function (service role only): the oldest QUEUED build, or a RUNNING one whose worker
-- stopped heartbeating (crashed). An org never has more than one build running at once (fresh heartbeat).
create function public.dataset_build_claim(p_worker text, p_stale_seconds int default 120) returns setof public.dataset_builds
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid;
begin
  select b.id into v_id from public.dataset_builds b
   where (b.status = 'queued' or (b.status = 'running' and b.heartbeat_at < now() - make_interval(secs => p_stale_seconds)))
     and not exists (select 1 from public.dataset_builds x
                      where x.org_id = b.org_id and x.status = 'running' and x.id <> b.id
                        and x.heartbeat_at >= now() - make_interval(secs => p_stale_seconds))
   order by b.created_at
   limit 1
   for update skip locked;
  if v_id is null then return; end if;
  return query
    update public.dataset_builds set status = 'running', worker = p_worker, started_at = coalesce(started_at, now()), heartbeat_at = now()
     where id = v_id returning *;
end $$;
revoke all on function public.dataset_build_claim(text, int) from public, anon, authenticated;
grant execute on function public.dataset_build_claim(text, int) to service_role;
