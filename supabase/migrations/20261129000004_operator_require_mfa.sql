-- Phase 4 P3b: operators (platform admins) must use two-factor login. Enforced here: is_platform_admin(), which every
-- operator function and policy checks (they raise 42501 otherwise), is true only for a 2FA-verified session (aal2).
-- A stolen operator password alone therefore opens nothing, also not through the Supabase API directly.

create or replace function private.is_platform_admin() returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null
    and coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2'
    and exists (select 1 from public.platform_admins p where p.user_id = (select auth.uid()))
$$;

-- The operator app asks this BEFORE the session is verified, to choose between "not an operator", "set up 2FA" and
-- "enter your code". Only the caller's own facts; never the factor secret.
create function private.operator_mfa_state() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'listed', exists (select 1 from public.platform_admins p where p.user_id = (select auth.uid())),
    'has_factor', exists (select 1 from auth.mfa_factors f where f.user_id = (select auth.uid()) and f.status = 'verified' and f.factor_type = 'totp'),
    'session_aal2', coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2')
  where (select auth.uid()) is not null;
$$;
revoke all on function private.operator_mfa_state() from public, anon;
grant execute on function private.operator_mfa_state() to authenticated;
create function public.operator_mfa_state() returns jsonb language sql stable security invoker set search_path = '' as $$ select private.operator_mfa_state() $$;
revoke all on function public.operator_mfa_state() from public, anon;
grant execute on function public.operator_mfa_state() to authenticated;
