-- Module F1 (Phase 5): per-project switch for collecting training data, with a recorded acceptance of the data-use terms.
-- project_training_settings: one row per project that ever touched the switch. collect = false is the default (no row = off).
--   Nobody writes it directly: the only way is public.set_training_collection (owner/admin), which also writes the consent log.
-- training_consents: append-only log of every real change of the switch (who, when, which terms version).
-- The gateway reads collect with the API key's project (one embedded select, cached with the key; no extra call per request).

create table public.project_training_settings (
  project_id             uuid primary key references public.projects(id) on delete cascade,
  org_id                 uuid not null references public.orgs(id) on delete cascade,
  collect                boolean not null default false,
  accepted_terms_version int check (accepted_terms_version >= 1),
  accepted_by            uuid references auth.users(id) on delete set null,
  accepted_at            timestamptz,
  updated_at             timestamptz not null default now(),
  check (not collect or (accepted_terms_version is not null and accepted_at is not null))
);
create index project_training_settings_org on public.project_training_settings (org_id);

create table public.training_consents (
  id            bigint generated always as identity primary key,
  org_id        uuid not null references public.orgs(id) on delete cascade,
  project_id    uuid not null references public.projects(id) on delete cascade,
  collect       boolean not null,
  terms_version int not null check (terms_version >= 1),
  changed_by    uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index training_consents_project on public.training_consents (project_id, id desc);

create function private.training_consents_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then raise exception 'the training consent log is append-only'; end if;
  -- DELETE only as part of deleting the whole organization or project (the parent row is already gone in a cascade)
  if exists (select 1 from public.projects p where p.id = old.project_id) then raise exception 'the training consent log is append-only'; end if;
  return old;
end $$;
revoke all on function private.training_consents_immutable() from public, anon, authenticated;
create trigger training_consents_no_change before update or delete on public.training_consents
  for each row execute function private.training_consents_immutable();

-- The current terms version. Bump it when the data-use text changes: switching ON needs the current version.
create function public.training_terms_version() returns int language sql immutable security invoker set search_path = '' as $$ select 1 $$;
revoke all on function public.training_terms_version() from public, anon;
grant execute on function public.training_terms_version() to authenticated;

create function private.set_training_collection(p_project uuid, p_on boolean, p_terms int) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
  v_was boolean;
begin
  select org_id into v_org from public.projects where id = p_project;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then
    raise exception 'not allowed' using errcode = '42501';   -- same answer for "no such project" and "not yours"
  end if;
  if p_on is null then raise exception 'on or off is required' using errcode = '22023'; end if;
  if p_on and p_terms is distinct from public.training_terms_version() then
    raise exception 'the data-use terms must be accepted (current version %)', public.training_terms_version() using errcode = '22023';
  end if;
  select collect into v_was from public.project_training_settings where project_id = p_project for update;
  if v_was is not distinct from p_on or (v_was is null and not p_on) then return; end if;   -- nothing changes: nothing is logged
  insert into public.project_training_settings as s (project_id, org_id, collect, accepted_terms_version, accepted_by, accepted_at, updated_at)
  values (p_project, v_org, p_on, case when p_on then p_terms end, case when p_on then auth.uid() end, case when p_on then now() end, now())
  on conflict (project_id) do update set
    collect = excluded.collect,
    accepted_terms_version = case when excluded.collect then excluded.accepted_terms_version else s.accepted_terms_version end,
    accepted_by = case when excluded.collect then excluded.accepted_by else s.accepted_by end,
    accepted_at = case when excluded.collect then excluded.accepted_at else s.accepted_at end,
    updated_at = now();
  insert into public.training_consents (org_id, project_id, collect, terms_version, changed_by)
  values (v_org, p_project, p_on, public.training_terms_version(), auth.uid());
end $$;
revoke all on function private.set_training_collection(uuid, boolean, int) from public, anon;
grant execute on function private.set_training_collection(uuid, boolean, int) to authenticated;

create function public.set_training_collection(p_project uuid, p_on boolean, p_terms int) returns void
language sql security invoker set search_path = '' as $$ select private.set_training_collection(p_project, p_on, p_terms) $$;
revoke all on function public.set_training_collection(uuid, boolean, int) from public, anon;
grant execute on function public.set_training_collection(uuid, boolean, int) to authenticated;

-- ---------------------------------------------------------------- RLS: read only; every write goes through the function
alter table public.project_training_settings enable row level security;  alter table public.project_training_settings force row level security;
alter table public.training_consents enable row level security;         alter table public.training_consents force row level security;
revoke all on public.project_training_settings, public.training_consents from anon, authenticated;
grant select on public.project_training_settings, public.training_consents to authenticated;
create policy project_training_settings_select on public.project_training_settings for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy training_consents_select on public.training_consents for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
