-- Module 1.19 test: create_org, invites, member list, last-owner guard. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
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

insert into auth.users (id, email, email_confirmed_at) values
 ('00000000-0000-0000-0000-0000000000c1','owner@t.test', now()),
 ('00000000-0000-0000-0000-0000000000c2','admin@t.test', now()),
 ('00000000-0000-0000-0000-0000000000c3','dev@t.test', now()),
 ('00000000-0000-0000-0000-0000000000c4','newbie@t.test', now()),
 ('00000000-0000-0000-0000-0000000000c5','unverified@t.test', null),
 ('00000000-0000-0000-0000-0000000000c6','outsider@t.test', now());

-- 1. a user creates an org and becomes its owner
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c1');
select public.create_org('  Acme  ') as org \gset
select pg_temp.check((select name from public.orgs where id = :'org') = 'Acme', 'create_org trims the name and the creator can read it');
select pg_temp.check((select role from public.org_members where org_id = :'org' and user_id = '00000000-0000-0000-0000-0000000000c1') = 'owner', 'creator is the owner');
select pg_temp.denied($$select public.create_org('')$$, 'empty org name refused', 'P0001');
select pg_temp.denied($$insert into public.orgs (name) values ('direct')$$, 'users still cannot insert orgs directly');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c6');
select pg_temp.check((select count(*) from public.orgs where id = :'org') = 0, 'outsider cannot see the new org');
select pg_temp.reset();
select pg_temp.as_user(NULL);
select pg_temp.denied($$select public.create_org('anon-ish')$$, 'create_org needs a signed-in user');
select pg_temp.reset();

-- 2. membership setup: admin + developer
insert into public.org_members values (:'org','00000000-0000-0000-0000-0000000000c2','admin'),(:'org','00000000-0000-0000-0000-0000000000c3','developer');

-- 3. who can invite whom
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c1');
select public.create_org_invite(:'org', '  NewBie@T.test ', 'analyst') as inv1 \gset
select pg_temp.check((select email from public.org_invites where id = :'inv1') = 'newbie@t.test', 'owner invites; email is lower-cased and trimmed');
select public.create_org_invite(:'org', 'newbie@t.test', 'developer') as inv1b \gset
select pg_temp.check(:'inv1b' = :'inv1' and (select role from public.org_invites where id = :'inv1') = 'developer', 're-inviting updates the pending invite instead of duplicating');
select pg_temp.denied($$select public.create_org_invite((select id from public.orgs where name='Acme'), 'owner@t.test', 'admin')$$, 'cannot invite an existing member', '23505');
select pg_temp.denied($$select public.create_org_invite((select id from public.orgs where name='Acme'), 'not-an-email', 'admin')$$, 'invalid email refused', 'P0001');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c2');
select pg_temp.check(public.create_org_invite(:'org', 'someone@t.test', 'developer') is not null, 'admin can invite a developer');
select pg_temp.denied($$select public.create_org_invite((select id from public.orgs where name='Acme'), 'boss@t.test', 'owner')$$, 'admin cannot invite an owner');
select pg_temp.check((select count(*) from public.org_invites) = 2, 'admin sees the org''s pending invites');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c3');
select pg_temp.denied($$select public.create_org_invite((select id from public.orgs where name='Acme'), 'x@t.test', 'developer')$$, 'developer cannot invite');
select pg_temp.check((select count(*) from public.org_invites) = 0, 'developer cannot even list invites');
select pg_temp.denied($$insert into public.org_invites (org_id, email, role) values ((select id from public.orgs where name='Acme'), 'direct@t.test', 'owner')$$, 'no direct insert into org_invites');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c6');
select pg_temp.denied($$select public.create_org_invite((select id from public.orgs where name='Acme'), 'x@t.test', 'developer')$$, 'outsider cannot invite into someone else''s org');
select pg_temp.reset();

-- 4. accepting
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c4');
select pg_temp.check(public.accept_my_invites() = 1, 'invited (verified) email joins on accept_my_invites');
select pg_temp.check((select role from public.org_members where org_id = :'org' and user_id = '00000000-0000-0000-0000-0000000000c4') = 'developer', 'with the role of the latest invite');
select pg_temp.check(public.accept_my_invites() = 0, 'accepting twice is a no-op');
select pg_temp.reset();
-- an invite for an UNVERIFIED email is never honoured
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c1');
select public.create_org_invite(:'org', 'unverified@t.test', 'admin');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c5');
select pg_temp.check(public.accept_my_invites() = 0, 'unverified email cannot claim an invite');
select pg_temp.reset();
-- expired invites are ignored
update public.org_invites set expires_at = now() - interval '1 day' where email = 'unverified@t.test';
update auth.users set email_confirmed_at = now() where id = '00000000-0000-0000-0000-0000000000c5';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c5');
select pg_temp.check(public.accept_my_invites() = 0, 'expired invites are ignored');
select pg_temp.reset();

-- 5. revoking
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c1');
select public.create_org_invite(:'org', 'gone@t.test', 'billing') as inv2 \gset
select public.revoke_org_invite(:'inv2');
select pg_temp.check((select count(*) from public.org_invites where id = :'inv2') = 0, 'owner revokes a pending invite');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c3');
select pg_temp.denied(format('select public.revoke_org_invite(%L)', (select id from public.org_invites where org_id = :'org' limit 1)), 'developer cannot revoke invites');
select pg_temp.reset();

-- 6. member list with emails: members only
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c3');
select pg_temp.check((select count(*) from public.list_org_members(:'org')) = 4 and exists (select 1 from public.list_org_members(:'org') where email = 'owner@t.test' and role = 'owner'), 'any member can list members with emails');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c6');
select pg_temp.denied(format('select * from public.list_org_members(%L)', :'org'), 'outsider cannot list another org''s members');
select pg_temp.reset();

-- 7. the last owner can never leave or be demoted; with a second owner it is fine
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c1');
select pg_temp.denied(format($f$update public.org_members set role = 'admin' where org_id = %L and user_id = '00000000-0000-0000-0000-0000000000c1'$f$, :'org'), 'sole owner cannot demote themselves', '23514');
select pg_temp.denied(format($f$delete from public.org_members where org_id = %L and user_id = '00000000-0000-0000-0000-0000000000c1'$f$, :'org'), 'sole owner cannot remove themselves', '23514');
update public.org_members set role = 'owner' where org_id = :'org' and user_id = '00000000-0000-0000-0000-0000000000c2';
update public.org_members set role = 'admin' where org_id = :'org' and user_id = '00000000-0000-0000-0000-0000000000c1';
select pg_temp.check((select count(*) from public.org_members where org_id = :'org' and role = 'owner') = 1, 'with a second owner the first may step down');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c2');
select pg_temp.denied(format($f$delete from public.org_members where org_id = %L and user_id = '00000000-0000-0000-0000-0000000000c2'$f$, :'org'), 'the new sole owner is protected too', '23514');
delete from public.orgs where id = :'org';
select pg_temp.check(not exists (select 1 from public.org_members where org_id = :'org'), 'deleting the whole org still works (cascade is not blocked by the guard)');
select pg_temp.reset();

-- 8. audit trail
select pg_temp.check((select count(*) from public.audit_log where action in ('member.invited','member.joined','member.invite_revoked')) >= 4, 'invites, joins and revocations are audited');
rollback;
\echo MEMBERS 1.19 TESTS PASSED
