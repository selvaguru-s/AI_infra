-- Phase 4 P3a: two-factor login (TOTP, Supabase Auth MFA) for customers.
-- An organization can require it. Enforced HERE, not only in the dashboard: private.has_role, which nearly every row-level
-- security rule and every org-scoped function uses, now also requires a 2FA-verified session (JWT claim aal = 'aal2') for
-- organizations that switched the requirement on. A password-only session then sees nothing of that organization, even
-- when it calls the Supabase API directly. Organizations that do not require it are unchanged.

alter table public.orgs add column require_mfa boolean not null default false;
-- no column grant: only private.set_org_require_mfa below changes it (owners, from a 2FA-verified session)

create or replace function private.has_role(p_org uuid, p_roles text[])
returns boolean
language sql stable security definer set search_path = ''
as $$
  select auth.uid() is not null and exists (
    select 1 from public.org_members m join public.orgs o on o.id = m.org_id
    where m.org_id = p_org and m.user_id = (select auth.uid()) and m.role = any (p_roles)
      and (not o.require_mfa or coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2')
  );
$$;

-- What the dashboard needs before it can show anything: does this user have a verified authenticator, and which of THEIR
-- organizations require one? (A password-only session in such an org cannot see the org through RLS, so it asks here.)
-- Never returns the factor's secret or anything about other users.
create function private.my_mfa_state() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'has_factor', exists (select 1 from auth.mfa_factors f where f.user_id = (select auth.uid()) and f.status = 'verified' and f.factor_type = 'totp'),
    'session_aal2', coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2',
    'required_by', coalesce((select jsonb_agg(o.name order by o.name) from public.org_members m join public.orgs o on o.id = m.org_id
                             where m.user_id = (select auth.uid()) and o.require_mfa), '[]'::jsonb))
  where (select auth.uid()) is not null;
$$;
revoke all on function private.my_mfa_state() from public, anon;
grant execute on function private.my_mfa_state() to authenticated;
create function public.my_mfa_state() returns jsonb language sql stable security invoker set search_path = '' as $$ select private.my_mfa_state() $$;
revoke all on function public.my_mfa_state() from public, anon;
grant execute on function public.my_mfa_state() to authenticated;

-- Only an owner, and only from a 2FA-verified session (so an owner cannot lock the org while having no authenticator,
-- and a stolen password alone cannot switch it off). Every change is written to the audit log.
create function private.set_org_require_mfa(p_org uuid, p_on boolean) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_old boolean;
begin
  if p_on is null then raise exception 'p_on is required' using errcode = '22023'; end if;
  if coalesce((select auth.jwt()) ->> 'aal', '') <> 'aal2' then
    raise exception 'Verify with your authenticator app first (two-factor login), then change this setting.' using errcode = '42501';
  end if;
  if not private.has_role(p_org, array['owner']) then
    raise exception 'Only owners can change the two-factor requirement.' using errcode = '42501';
  end if;
  select require_mfa into v_old from public.orgs where id = p_org for update;
  if v_old = p_on then return; end if;
  update public.orgs set require_mfa = p_on where id = p_org;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (p_org, (select auth.uid()), case when p_on then 'org.mfa_required' else 'org.mfa_not_required' end, 'orgs', p_org::text, '{}');
end $$;
revoke all on function private.set_org_require_mfa(uuid, boolean) from public, anon;
grant execute on function private.set_org_require_mfa(uuid, boolean) to authenticated;
create function public.set_org_require_mfa(p_org uuid, p_on boolean) returns void language sql security invoker set search_path = ''
  as $$ select private.set_org_require_mfa(p_org, p_on) $$;
revoke all on function public.set_org_require_mfa(uuid, boolean) from public, anon;
grant execute on function public.set_org_require_mfa(uuid, boolean) to authenticated;
