-- Phase 4 P1 test: worker bookkeeping updates are not audited; real changes, inserts and deletes still are. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;
create function pg_temp.n(t text) returns bigint language sql as $$ select count(*) from public.audit_log where target_type = t and ts = now() $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000a0d01', 'audit-p1-owner@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000a0d01' \gset
insert into public.projects (org_id, name) values (:'org', 'audit-p1') returning id as proj \gset

-- quality monitors: the worker's cycle (cursor, last run, lease, status) is not audited; a person's change is
insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (:'org', :'proj', 'audit-p1-mon', 'Judge whether the answer is correct.') returning id as mon \gset
select pg_temp.check(pg_temp.n('quality_monitors') = 1, 'creating a monitor is audited');
-- now() is fixed inside a transaction, so backdate updated_at (guard off for this one statement): the guard's updated_at := now()
-- on the next update must then count as a real difference, exactly as it does for the live worker
alter table public.quality_monitors disable trigger quality_monitors_guard;
alter table public.quality_monitors disable trigger quality_monitors_audit;
update public.quality_monitors set updated_at = now() - interval '1 hour' where id = :'mon';
alter table public.quality_monitors enable trigger quality_monitors_guard;
alter table public.quality_monitors enable trigger quality_monitors_audit;
update public.quality_monitors set lease_until = now() + interval '1 minute' where id = :'mon';
update public.quality_monitors set scan_cursor = now(), last_run_at = now(), lease_until = null, status = 'ok', status_note = null where id = :'mon';
select pg_temp.check(pg_temp.n('quality_monitors') = 1, 'the worker cycle (lease, cursor, last run, status) adds no audit rows');
update public.quality_monitors set name = 'audit-p1-renamed' where id = :'mon';
select pg_temp.check(pg_temp.n('quality_monitors') = 2, 'renaming a monitor is audited');
update public.quality_monitors set name = 'audit-p1-renamed' where id = :'mon';
select pg_temp.check(pg_temp.n('quality_monitors') = 2, 'an update that changes nothing adds no audit row');
update public.quality_monitors set enabled = not enabled, lease_until = now() where id = :'mon';
select pg_temp.check(pg_temp.n('quality_monitors') = 3, 'a real change mixed with bookkeeping is still audited');

-- datasets: size and report refreshes are bookkeeping; deleting is audited
insert into public.datasets (org_id, project_id, name) values (:'org', :'proj', 'audit-p1-ds') returning id as ds \gset
update public.datasets set size = 5 where id = :'ds';
update public.datasets set report = '{"ok": true}' where id = :'ds';
select pg_temp.check(pg_temp.n('datasets') = 1, 'dataset size and report refreshes add no audit rows');
delete from public.datasets where id = :'ds';
select pg_temp.check(pg_temp.n('datasets') = 2, 'deleting a dataset is audited');

-- other tables keep auditing every real update
update public.projects set name = 'audit-p1-b' where id = :'proj';
select pg_temp.check((select count(*) from public.audit_log where target_type = 'projects' and action = 'projects.update' and target_id = :'proj') = 1, 'a project rename is audited');

do $$ begin raise notice 'AUDIT BOOKKEEPING P1 TESTS PASSED'; end $$;
rollback;
