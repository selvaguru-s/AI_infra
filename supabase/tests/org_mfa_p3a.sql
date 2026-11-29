-- Phase 4 P3a test: an organization can require two-factor login, and the database enforces it (has_role needs aal2).
-- One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid, aal text default 'aal1') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', aal)::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.reset() returns void language plpgsql as $$ begin execute 'reset role'; end $$;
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

-- owner (with a verified authenticator), an admin, an analyst; a second org of the owner that does not require 2FA
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000f3a01', 'mfa-owner@t.test'), ('00000000-0000-0000-0000-0000000f3a02', 'mfa-admin@t.test'),
  ('00000000-0000-0000-0000-0000000f3a03', 'mfa-analyst@t.test');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
  values (gen_random_uuid(), '00000000-0000-0000-0000-0000000f3a01', 'phone', 'totp', 'verified', now(), now());
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000f3a01' \gset
insert into public.orgs (name) values ('mfa-second') returning id as org2 \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000f3a02', '00000000-0000-0000-0000-0000000f3a03'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000f3a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000f3a03', 'analyst'),
  (:'org2', '00000000-0000-0000-0000-0000000f3a01', 'owner');
insert into public.projects (org_id, name) values (:'org', 'mfa-proj'), (:'org2', 'mfa-proj-2');

-- before: a password-only session works as always
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a01');
select pg_temp.check((select count(*) from public.projects where org_id = :'org') = 1, 'no requirement: a password-only session sees the org');
select pg_temp.check((public.my_mfa_state() ->> 'has_factor')::boolean and not (public.my_mfa_state() ->> 'session_aal2')::boolean
  and public.my_mfa_state() -> 'required_by' = '[]'::jsonb, 'my_mfa_state: has a factor, password-only session, nothing required');

-- switching it on: owner only, and only from a 2FA-verified session; never by a direct update
select pg_temp.denied($q$select public.set_org_require_mfa('$q$ || :'org' || $q$', true)$q$, 'an owner with a password-only session cannot switch it on');
select pg_temp.denied($q$update public.orgs set require_mfa = true where id = '$q$ || :'org' || $q$'$q$, 'the column cannot be updated directly');
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a02', 'aal2');
select pg_temp.denied($q$select public.set_org_require_mfa('$q$ || :'org' || $q$', true)$q$, 'an admin cannot switch it on');
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a01', 'aal2');
select public.set_org_require_mfa(:'org', true);
select public.set_org_require_mfa(:'org', true); -- repeated: no second audit row
select pg_temp.reset();
select pg_temp.check((select require_mfa from public.orgs where id = :'org'), 'an owner with a verified session switched it on');
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action = 'org.mfa_required' and actor = '00000000-0000-0000-0000-0000000f3a01') = 1, 'the change is in the audit log once');

-- enforced by the database: a password-only session sees nothing of THIS org, and can do nothing in it
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a01');
select pg_temp.check((select count(*) from public.projects where org_id = :'org') = 0, 'owner, password only: no projects');
select pg_temp.check((select count(*) from public.orgs where id = :'org') = 0, 'owner, password only: the org itself is hidden');
select pg_temp.check((select count(*) from public.org_members where org_id = :'org') = 0, 'owner, password only: no member list');
select pg_temp.check((select count(*) from public.projects where org_id = :'org2') = 1, 'the owner''s OTHER org (no requirement) still works with a password only');
select pg_temp.denied($q$select public.set_org_require_mfa('$q$ || :'org' || $q$', false)$q$, 'a password-only session cannot switch it off');
select pg_temp.check(jsonb_array_length(public.my_mfa_state() -> 'required_by') = 1, 'my_mfa_state names the org that requires it (the dashboard needs this to ask)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a03');
select pg_temp.check((select count(*) from public.projects where org_id = :'org') = 0, 'analyst, password only: no projects');
select pg_temp.check(not (public.my_mfa_state() ->> 'has_factor')::boolean and jsonb_array_length(public.my_mfa_state() -> 'required_by') = 1,
  'analyst without an authenticator: told that one org requires it');
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a03', 'aal2');
select pg_temp.check((select count(*) from public.projects where org_id = :'org') = 1, 'analyst, 2FA-verified session: sees the projects again');
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a01', 'aal2');
select pg_temp.check((select count(*) from public.projects where org_id = :'org') = 1, 'owner, 2FA-verified session: sees the projects');
select public.set_org_require_mfa(:'org', false);
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3a03');
select pg_temp.check((select count(*) from public.projects where org_id = :'org') = 1, 'switched off: a password-only session works again');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action = 'org.mfa_not_required') = 1, 'switching off is audited');

-- anonymous callers get nothing
select set_config('request.jwt.claims', '{"role":"authenticated"}', true), set_config('request.jwt.claim.sub', '', true);
set local role authenticated;
select pg_temp.check((select public.my_mfa_state()) is null, 'my_mfa_state without a user returns nothing');
reset role;
set local role anon;
select pg_temp.denied('select public.my_mfa_state()', 'anonymous callers may not call it');
reset role;

do $$ begin raise notice 'ORG MFA P3A TESTS PASSED'; end $$;
rollback;
