-- Post-Phase-4 M7 test: audit log retention. The setting, who may change it, the purge (only old rows, only past each org's own retention), that the append-only rule still holds for everything else. One transaction, rolled back. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b8a01', 'ar-owner@t.test'), ('00000000-0000-0000-0000-0000000b8a02', 'ar-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b8a03', 'ar-dev@t.test'), ('00000000-0000-0000-0000-0000000b8a04', 'ar-analyst@t.test'), ('00000000-0000-0000-0000-0000000b8a05', 'ar-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b8a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b8a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b8a02', '00000000-0000-0000-0000-0000000b8a03', '00000000-0000-0000-0000-0000000b8a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b8a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b8a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b8a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'ar-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ar-other-proj') returning id as oproj \gset
insert into public.projects (org_id, name) values (:'org', 'ar-proj-2') returning id as proj2 \gset

-- ---- the setting
select pg_temp.check((select audit_retention_days from public.orgs where id = :'org') = 365, 'the default is 365 days');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a01');
update public.orgs set audit_retention_days = 120 where id = :'org';
select pg_temp.check((select audit_retention_days from public.orgs where id = :'org') = 120, 'an owner changes it');
select pg_temp.denied($q$update public.orgs set audit_retention_days = 30 where id = '$q$ || :'org' || $q$'$q$, 'under 90 days is refused', '23514');
select pg_temp.denied($q$update public.orgs set audit_retention_days = 4000 where id = '$q$ || :'org' || $q$'$q$, 'over 3650 days is refused', '23514');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a03');
update public.orgs set audit_retention_days = 90 where id = :'org';
select pg_temp.reset();
select pg_temp.check((select audit_retention_days from public.orgs where id = :'org') = 120, 'a developer cannot change it (the update changes nothing)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a05');
update public.orgs set audit_retention_days = 90 where id = :'org';
select pg_temp.reset();
select pg_temp.check((select audit_retention_days from public.orgs where id = :'org') = 120, 'another organization''s owner cannot either');

-- ---- the append-only rule still holds for everyone
insert into public.audit_log (org_id, actor, action, target_type, ts) values (:'org', null, 'test.old', 'orgs', now() - interval '200 days') returning id as old_id \gset
insert into public.audit_log (org_id, actor, action, target_type, ts) values (:'org', null, 'test.fresh', 'orgs', now() - interval '10 days') returning id as fresh_id \gset
insert into public.audit_log (org_id, actor, action, target_type, ts) values (:'other', null, 'test.other_old', 'orgs', now() - interval '200 days') returning id as other_id \gset
select pg_temp.denied($q$delete from public.audit_log where id = $q$ || :'old_id', 'even the table owner cannot delete an entry', 'P0001');
select pg_temp.denied($q$update public.audit_log set action = 'x' where id = $q$ || :'old_id', 'nor change one', 'P0001');
set local role service_role;   -- what our servers run as: the flag set by hand is not enough, the role must be the function's owner
select set_config('gateway.audit_purge', 'on', true);
select pg_temp.denied($q$delete from public.audit_log where id = $q$ || :'old_id', 'the service role cannot delete an entry even with the flag set by hand', 'P0001');
select pg_temp.reset();
select pg_temp.denied($q$select private.purge_audit_log()$q$ , 'a signed-in person cannot call the purge', '42501') from (select pg_temp.as_user('00000000-0000-0000-0000-0000000b8a01')) x;
select pg_temp.reset();

-- ---- the purge: org A keeps 120 days, org B (the other) keeps the default 365
select private.purge_audit_log() as purged \gset
select pg_temp.check((select count(*) from public.audit_log where id = :'old_id') = 0, 'an entry older than the organization''s retention is gone');
select pg_temp.check((select count(*) from public.audit_log where id = :'fresh_id') = 1, 'a newer entry stays');
select pg_temp.check((select count(*) from public.audit_log where id = :'other_id') = 1, 'another organization keeps its entry (200 days is inside its 365)');
select pg_temp.check((select (metadata ->> 'deleted')::int >= 1 and (metadata ->> 'retention_days')::int = 120 from public.audit_log where org_id = :'org' and action = 'audit_log.purge' order by id desc limit 1), 'the purge leaves one entry saying how many were removed');
select pg_temp.check(:'purged'::int >= 1, 'it reports how many it removed');
select pg_temp.check(current_setting('gateway.audit_purge', true) = 'off', 'the flag is switched off again');
select pg_temp.denied($q$delete from public.audit_log where id = $q$ || :'fresh_id', 'after the purge nothing can be deleted by hand again', 'P0001');
select pg_temp.check((select count(*) from cron.job where jobname = 'audit-log-purge') <= 1, 'at most one purge job is scheduled');

-- ---- cleanup (deleting the org removes its entries through the cascade? no: audit_log has no FK, so the rows stay until the next purge; that is by design)
do $$ begin raise notice 'AUDIT RETENTION M7 TESTS PASSED'; end $$;
rollback;
