-- Module 1.19: organizations created by users, member invites, member listing, last-owner guard.
-- Same pattern as keys: SECURITY DEFINER code lives in the non-exposed `private` schema and re-checks
-- roles itself; public.* are SECURITY INVOKER wrappers PostgREST can call.

-- ---------- invites (no direct DML for users: only the RPCs below) ----------
create table public.org_invites (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  email text not null check (email = lower(email) and length(email) between 3 and 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  role text not null check (role in ('owner','admin','developer','analyst','billing')),
  invited_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz
);
create unique index org_invites_pending_uniq on public.org_invites (org_id, email) where accepted_at is null;
create index org_invites_email_idx on public.org_invites (email) where accepted_at is null;

alter table public.org_invites enable row level security;
alter table public.org_invites force row level security;
revoke all on public.org_invites from anon, authenticated;
grant select on public.org_invites to authenticated;
create policy org_invites_select on public.org_invites for select to authenticated
  using (private.has_role(org_id, array['owner','admin']));

-- ---------- last owner can never be removed or demoted ----------
create function private.keep_one_owner() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if old.role = 'owner' and (tg_op = 'DELETE' or new.role <> 'owner')
     and exists (select 1 from public.orgs o where o.id = old.org_id)            -- not while the org itself is being deleted
     and not exists (select 1 from public.org_members m where m.org_id = old.org_id and m.role = 'owner' and m.user_id <> old.user_id) then
    raise exception 'an organization must keep at least one owner: make someone else an owner first' using errcode = '23514';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
revoke all on function private.keep_one_owner() from public, anon, authenticated;
create trigger org_members_keep_one_owner before update or delete on public.org_members
  for each row execute function private.keep_one_owner();

-- ---------- create an organization ----------
create function private.create_org(p_name text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_org uuid; v_user uuid := (select auth.uid());
begin
  if v_user is null then raise exception 'sign in first' using errcode = '42501'; end if;
  p_name := btrim(coalesce(p_name, ''));
  if length(p_name) not between 1 and 120 then raise exception 'organization name must be 1-120 characters'; end if;
  if (select count(*) from public.org_members where user_id = v_user and role = 'owner') >= 10 then
    raise exception 'you already own the maximum number of organizations (10)' using errcode = '54000';
  end if;
  insert into public.orgs (name) values (p_name) returning id into v_org;
  insert into public.org_members (org_id, user_id, role) values (v_org, v_user, 'owner');
  return v_org;
end $$;

-- ---------- invites ----------
create function private.create_org_invite(p_org uuid, p_email text, p_role text) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid; v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if not (private.has_role(p_org, array['owner']) or (private.has_role(p_org, array['admin']) and p_role <> 'owner')) then
    raise exception 'not allowed to invite this role in this organization' using errcode = '42501';
  end if;
  if p_role not in ('owner','admin','developer','analyst','billing') then raise exception 'unknown role'; end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or length(v_email) > 254 then raise exception 'enter a valid email address'; end if;
  if exists (select 1 from auth.users u join public.org_members m on m.user_id = u.id where m.org_id = p_org and lower(u.email) = v_email) then
    raise exception 'this person is already a member' using errcode = '23505';
  end if;
  insert into public.org_invites (org_id, email, role, invited_by) values (p_org, v_email, p_role, (select auth.uid()))
  on conflict (org_id, email) where accepted_at is null
  do update set role = excluded.role, invited_by = excluded.invited_by, created_at = now(), expires_at = now() + interval '14 days'
  returning id into v_id;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (p_org, (select auth.uid()), 'member.invited', 'org_invite', v_id::text, jsonb_build_object('email', v_email, 'role', p_role));
  return v_id;
end $$;

create function private.revoke_org_invite(p_invite uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare i public.org_invites;
begin
  select * into i from public.org_invites where id = p_invite and accepted_at is null;
  if not found or not (private.has_role(i.org_id, array['owner']) or (private.has_role(i.org_id, array['admin']) and i.role <> 'owner')) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  delete from public.org_invites where id = p_invite;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (i.org_id, (select auth.uid()), 'member.invite_revoked', 'org_invite', p_invite::text, jsonb_build_object('email', i.email));
end $$;

-- Called by the dashboard after sign-in: joins the caller to every org that invited their VERIFIED email.
create function private.accept_my_invites() returns int
language plpgsql security definer set search_path = ''
as $$
declare v_user uuid := (select auth.uid()); v_email text; v_n int := 0; i record;
begin
  if v_user is null then return 0; end if;
  select lower(email) into v_email from auth.users where id = v_user and email_confirmed_at is not null;
  if v_email is null then return 0; end if;
  for i in select * from public.org_invites where email = v_email and accepted_at is null and expires_at > now() for update loop
    insert into public.org_members (org_id, user_id, role) values (i.org_id, v_user, i.role) on conflict do nothing;
    update public.org_invites set accepted_at = now() where id = i.id;
    insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
    values (i.org_id, v_user, 'member.joined', 'org_invite', i.id::text, jsonb_build_object('role', i.role));
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- Member list WITH emails (auth.users is not readable by users): any member of the org may list it.
create function private.list_org_members(p_org uuid)
returns table (user_id uuid, email text, role text, created_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not private.has_role(p_org, array['owner','admin','developer','analyst','billing']) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;
  return query select m.user_id, u.email::text, m.role, m.created_at
    from public.org_members m join auth.users u on u.id = m.user_id where m.org_id = p_org order by m.created_at;
end $$;

create function public.create_org(p_name text) returns uuid language sql security invoker set search_path = '' as $$ select private.create_org(p_name) $$;
create function public.create_org_invite(p_org uuid, p_email text, p_role text) returns uuid language sql security invoker set search_path = '' as $$ select private.create_org_invite(p_org, p_email, p_role) $$;
create function public.revoke_org_invite(p_invite uuid) returns void language sql security invoker set search_path = '' as $$ select private.revoke_org_invite(p_invite) $$;
create function public.accept_my_invites() returns int language sql security invoker set search_path = '' as $$ select private.accept_my_invites() $$;
create function public.list_org_members(p_org uuid) returns table (user_id uuid, email text, role text, created_at timestamptz)
  language sql stable security invoker set search_path = '' as $$ select * from private.list_org_members(p_org) $$;

revoke all on function private.create_org(text), private.create_org_invite(uuid, text, text), private.revoke_org_invite(uuid),
  private.accept_my_invites(), private.list_org_members(uuid) from public, anon;
grant execute on function private.create_org(text), private.create_org_invite(uuid, text, text), private.revoke_org_invite(uuid),
  private.accept_my_invites(), private.list_org_members(uuid) to authenticated;
revoke all on function public.create_org(text), public.create_org_invite(uuid, text, text), public.revoke_org_invite(uuid),
  public.accept_my_invites(), public.list_org_members(uuid) from public, anon;
grant execute on function public.create_org(text), public.create_org_invite(uuid, text, text), public.revoke_org_invite(uuid),
  public.accept_my_invites(), public.list_org_members(uuid) to authenticated;
