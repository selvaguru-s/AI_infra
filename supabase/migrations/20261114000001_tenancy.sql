-- Module 1.1: tenancy (orgs, projects, org_members) + RLS.
-- Authorization comes from org_members (not JWT user_metadata, which users can edit).

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

create table public.orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  plan text not null default 'free',
  region text not null default 'us',
  data_collection_enabled boolean not null default false,
  retention_days int not null default 30 check (retention_days > 0),
  security_policy_id uuid,
  created_at timestamptz not null default now()
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  environment text not null default 'prod',
  cache_settings jsonb not null default '{}',
  routing_settings jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index projects_org_id_idx on public.projects (org_id);

create table public.org_members (
  org_id uuid not null references public.orgs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner','admin','developer','analyst','billing')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index org_members_user_id_idx on public.org_members (user_id);

-- Helper: does the calling user hold one of these roles in the org?
-- SECURITY DEFINER avoids RLS recursion on org_members; lives in a non-exposed schema.
create function private.has_role(p_org uuid, p_roles text[])
returns boolean
language sql stable security definer set search_path = ''
as $$
  select auth.uid() is not null and exists (
    select 1 from public.org_members m
    where m.org_id = p_org and m.user_id = (select auth.uid()) and m.role = any (p_roles)
  );
$$;
revoke all on function private.has_role(uuid, text[]) from public, anon;
grant execute on function private.has_role(uuid, text[]) to authenticated;

alter table public.orgs enable row level security;
alter table public.projects enable row level security;
alter table public.org_members enable row level security;
alter table public.orgs force row level security;
alter table public.projects force row level security;
alter table public.org_members force row level security;

revoke all on public.orgs, public.projects, public.org_members from anon, authenticated;
grant select, update, delete on public.orgs to authenticated;
grant select, insert, update, delete on public.projects, public.org_members to authenticated;

-- orgs (rows are created by the signup trigger; no direct insert)
create policy orgs_select on public.orgs for select to authenticated
  using (private.has_role(id, array['owner','admin','developer','analyst','billing']));
create policy orgs_update on public.orgs for update to authenticated
  using (private.has_role(id, array['owner','admin']))
  with check (private.has_role(id, array['owner','admin']));
create policy orgs_delete on public.orgs for delete to authenticated
  using (private.has_role(id, array['owner']));

-- projects (billing role sees invoices only, not projects)
create policy projects_select on public.projects for select to authenticated
  using (private.has_role(org_id, array['owner','admin','developer','analyst']));
create policy projects_insert on public.projects for insert to authenticated
  with check (private.has_role(org_id, array['owner','admin']));
create policy projects_update on public.projects for update to authenticated
  using (private.has_role(org_id, array['owner','admin']))
  with check (private.has_role(org_id, array['owner','admin']));
create policy projects_delete on public.projects for delete to authenticated
  using (private.has_role(org_id, array['owner','admin']));

-- org_members: any member can list; owners manage all; admins manage everyone except owners
create policy members_select on public.org_members for select to authenticated
  using (private.has_role(org_id, array['owner','admin','developer','analyst','billing']));
create policy members_insert on public.org_members for insert to authenticated
  with check (private.has_role(org_id, array['owner'])
    or (private.has_role(org_id, array['admin']) and role <> 'owner'));
create policy members_update on public.org_members for update to authenticated
  using (private.has_role(org_id, array['owner'])
    or (private.has_role(org_id, array['admin']) and role <> 'owner'))
  with check (private.has_role(org_id, array['owner'])
    or (private.has_role(org_id, array['admin']) and role <> 'owner'));
create policy members_delete on public.org_members for delete to authenticated
  using (private.has_role(org_id, array['owner'])
    or (private.has_role(org_id, array['admin']) and role <> 'owner'));

-- Signup: every new user gets a personal org and becomes its owner.
create function private.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare v_org uuid;
begin
  insert into public.orgs (name)
  values (coalesce(nullif(split_part(new.email, '@', 1), ''), 'My') || '''s organization')
  returning id into v_org;
  insert into public.org_members (org_id, user_id, role) values (v_org, new.id, 'owner');
  return new;
end;
$$;
revoke all on function private.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function private.handle_new_user();
