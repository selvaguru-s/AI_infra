-- Phase 4 P3b test: an operator is an operator only in a 2FA-verified session (aal2). One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid, aal text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', aal)::text, true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000f3b01', 'op-mfa@t.test'), ('00000000-0000-0000-0000-0000000f3b02', 'cust-mfa@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000000f3b01');

-- an operator with a password-only session is NOT an operator: functions refuse, the state says what to do
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3b01', 'aal1');
select pg_temp.check(not public.is_platform_admin(), 'operator, password only: is_platform_admin() is false');
select pg_temp.denied('select public.platform_list_own_models(null)', 'operator, password only: an operator function refuses (42501)');
select pg_temp.denied('select * from public.platform_list_routes()', 'operator, password only: the catalog list refuses');
select pg_temp.check((public.operator_mfa_state() ->> 'listed')::boolean and not (public.operator_mfa_state() ->> 'has_factor')::boolean
  and not (public.operator_mfa_state() ->> 'session_aal2')::boolean, 'operator_mfa_state: listed, no authenticator yet, password-only session');

-- the same operator, 2FA-verified
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3b01', 'aal2');
select pg_temp.check(public.is_platform_admin(), 'operator, 2FA-verified: is_platform_admin() is true');
select pg_temp.check(jsonb_typeof(public.platform_list_own_models(null)) = 'object', 'operator, 2FA-verified: an operator function works');

-- a customer is never an operator, verified or not
select pg_temp.as_user('00000000-0000-0000-0000-0000000f3b02', 'aal2');
select pg_temp.check(not public.is_platform_admin(), 'a 2FA-verified customer is not an operator');
select pg_temp.check(not (public.operator_mfa_state() ->> 'listed')::boolean, 'operator_mfa_state tells a customer they are not listed');
reset role;
set local role anon;
select pg_temp.denied('select public.operator_mfa_state()', 'anonymous callers may not call operator_mfa_state');
reset role;

do $$ begin raise notice 'OPERATOR MFA P3B TESTS PASSED'; end $$;
rollback;
