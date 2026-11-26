-- Module F4 test: public.can_manage_training (owner and admin yes; developer, analyst, billing, another org, anonymous no). Rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004200a1', 'tm-owner@t.test'), ('00000000-0000-0000-0000-0000004200b1', 'tm-other@t.test'),
  ('00000000-0000-0000-0000-0000004200a2', 'tm-analyst@t.test'), ('00000000-0000-0000-0000-0000004200a3', 'tm-dev@t.test'),
  ('00000000-0000-0000-0000-0000004200a4', 'tm-admin@t.test'), ('00000000-0000-0000-0000-0000004200a5', 'tm-billing@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000004200a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000004200b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in
  ('00000000-0000-0000-0000-0000004200a2', '00000000-0000-0000-0000-0000004200a3', '00000000-0000-0000-0000-0000004200a4', '00000000-0000-0000-0000-0000004200a5'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000004200a2', 'analyst'),
  (:'org', '00000000-0000-0000-0000-0000004200a3', 'developer'), (:'org', '00000000-0000-0000-0000-0000004200a4', 'admin'),
  (:'org', '00000000-0000-0000-0000-0000004200a5', 'billing');

select pg_temp.as_user('00000000-0000-0000-0000-0000004200a1');
select pg_temp.check(public.can_manage_training(:'org'), 'an owner can manage training data');
select pg_temp.check(not public.can_manage_training(:'other'), 'an owner cannot manage another org''s training data');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004200a4');
select pg_temp.check(public.can_manage_training(:'org'), 'an admin can');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004200a3');
select pg_temp.check(not public.can_manage_training(:'org'), 'a developer cannot');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004200a2');
select pg_temp.check(not public.can_manage_training(:'org'), 'an analyst cannot');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000004200a5');
select pg_temp.check(not public.can_manage_training(:'org'), 'billing cannot');
reset role;
-- anonymous: no execute right
do $$ begin
  begin set local role anon; perform public.can_manage_training('00000000-0000-0000-0000-000000000000');
  exception when insufficient_privilege then raise notice 'ok: anonymous cannot call it'; return; end;
  raise exception 'FAIL: anonymous could call it';
end $$;
reset role;
do $$ begin raise notice 'F4 TRAINING MANAGE TESTS PASSED'; end $$;
rollback;
