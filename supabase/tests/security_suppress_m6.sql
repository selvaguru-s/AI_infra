-- Post-Phase-4 M6 test: the suppress list. Salts, who may add and remove, validation, what the effective policy carries (salt for the gateway only). One transaction, rolled back. One transaction, rolled back.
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
create function pg_temp.merge(o text, p text) returns jsonb language sql as $$ select private.merge_security_policy(o::jsonb, p::jsonb) $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b7a01', 'su-owner@t.test'), ('00000000-0000-0000-0000-0000000b7a02', 'su-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b7a03', 'su-dev@t.test'), ('00000000-0000-0000-0000-0000000b7a04', 'su-analyst@t.test'), ('00000000-0000-0000-0000-0000000b7a05', 'su-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b7a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b7a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b7a02', '00000000-0000-0000-0000-0000000b7a03', '00000000-0000-0000-0000-0000000b7a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b7a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b7a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b7a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'su-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'su-other-proj') returning id as oproj \gset
insert into public.projects (org_id, name) values (:'org', 'su-proj-2') returning id as proj2 \gset

-- ---- every organization has its own secret salt, and nobody but the gateway can read it
select pg_temp.check((select count(*) from public.security_org_salts where org_id in (:'org', :'other')) = 2, 'both organizations have a salt');
select pg_temp.check((select count(distinct salt) from public.security_org_salts where org_id in (:'org', :'other')) = 2 and (select min(char_length(salt)) from public.security_org_salts) >= 32, 'the salts differ and are long');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a01');
select pg_temp.denied('select * from public.security_org_salts', 'an owner cannot read the salt table');
select pg_temp.reset();

-- ---- who may add and remove
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a01');
select public.add_security_suppression(:'org', null, 'injection', 'injection.user', md5('a'), 'known false alarm', 30) as s1 \gset
select public.add_security_suppression(:'org', :'proj', 'harm', 'insult', md5('b'), '', null) as s2 \gset
select pg_temp.check(:'s1' is not null and :'s2' is not null, 'an owner adds an organization-wide and a project-only entry');
select pg_temp.check((select count(*) from public.security_suppressions where org_id = :'org') = 2, 'the owner reads them back');
select public.add_security_suppression(:'org', null, 'injection', 'injection.user', md5('a'), 'updated note', null);
select pg_temp.check((select count(*) from public.security_suppressions where org_id = :'org') = 2 and (select note from public.security_suppressions where id = :'s1') = 'updated note'
  and (select expires_at from public.security_suppressions where id = :'s1') is null, 'adding the same finding again changes it, it does not duplicate');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a02');
select pg_temp.check((select count(*) from public.security_suppressions where org_id = :'org') = 2, 'an admin can read the list');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a03');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'injection', 'x', md5('z'), '', 5)$q$, 'a developer cannot add');
select pg_temp.denied($q$select public.delete_security_suppression('$q$ || :'s1' || $q$')$q$, 'a developer cannot remove');
select pg_temp.check((select count(*) from public.security_suppressions where org_id = :'org') = 0, 'a developer cannot even read the list');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a04');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'injection', 'x', md5('z'), '', 5)$q$, 'an analyst cannot add');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a05');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'injection', 'x', md5('z'), '', 5)$q$, 'another organization''s owner cannot add');
select pg_temp.denied($q$select public.delete_security_suppression('$q$ || :'s1' || $q$')$q$, 'another organization''s owner cannot remove');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'other' || $q$', '$q$ || :'proj' || $q$', 'injection', 'x', md5('z'), '', 5)$q$, 'a project of another organization is refused');
select pg_temp.check((select count(*) from public.security_suppressions where org_id = :'org') = 0, 'another organization cannot read the list');
select pg_temp.reset();

-- ---- validation (clear sentences, 22023)
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a01');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'pii', 'x', md5('z'), '', 5)$q$, 'only injection and harm can be silenced', '22023');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'injection', 'x', 'NOT-A-HASH', '', 5)$q$, 'a fingerprint must be 32 hex characters', '22023');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'injection', '', md5('z'), '', 5)$q$, 'a label is required', '22023');
select pg_temp.denied($q$select public.add_security_suppression('$q$ || :'org' || $q$', null, 'injection', 'x', md5('z'), '', 400)$q$, 'a period over a year is refused', '22023');
select pg_temp.reset();

-- ---- the effective policy: nothing without a policy; with one, the list (and the salt only for the gateway)
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'proj') is null, 'a list alone is not a policy');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"injection":{"mode":"block"}}}');
select pg_temp.reset();
select pg_temp.check((select (p.effective_security_policy -> 'suppress' -> 'items') @> ('[{"g":"injection","l":"injection.user","h":"' || md5('a') || '"},{"g":"harm","l":"insult","h":"' || md5('b') || '"}]')::jsonb
  from public.projects p where p.id = :'proj'), 'the project sees the organization-wide entry and its own');
select pg_temp.check((select not (p.effective_security_policy -> 'suppress') ? 'salt' from public.projects p where p.id = :'proj'), 'without the service role there is no salt in the policy');
select pg_temp.check((select (p.effective_security_policy -> 'suppress' -> 'items') @> ('[{"h":"' || md5('a') || '"}]')::jsonb and not (p.effective_security_policy -> 'suppress' -> 'items') @> ('[{"h":"' || md5('b') || '"}]')::jsonb
  from public.projects p where p.id = :'proj2'), 'another project of the organization gets only the organization-wide entry');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.check((select (p.effective_security_policy -> 'suppress' ->> 'salt') = (select salt from public.security_org_salts where org_id = :'org') from public.projects p where p.id = :'proj'), 'the gateway (service role) gets the organization''s salt');
select set_config('request.jwt.claims', '', true);

-- ---- expired entries are not delivered; removing works
update public.security_suppressions set expires_at = now() - interval '1 day' where id = :'s1';
select pg_temp.check((select not (p.effective_security_policy -> 'suppress' -> 'items') @> ('[{"h":"' || md5('a') || '"}]')::jsonb from public.projects p where p.id = :'proj'), 'an expired entry is not delivered');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b7a02');
select public.delete_security_suppression(:'s2');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.security_suppressions where id = :'s2') = 0, 'an admin removes an entry');
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and target_type like '%suppression%') >= 2, 'adding and removing are in the audit log');

-- ---- cleanup
delete from public.orgs where id = :'org';
do $$ begin raise notice 'SECURITY SUPPRESSIONS M6 TESTS PASSED'; end $$;
rollback;
