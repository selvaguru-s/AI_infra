-- M7: audit log retention. The audit log is append-only (even for privileged roles), so old entries could never be removed and the table would grow forever.
-- Each organization now has audit_retention_days (default 365, from 90 to 3650; owners and admins change it like the request log retention). A daily pg_cron
-- job deletes entries older than that through ONE function, private.purge_audit_log(), which is the only way the append-only trigger lets a row go: the function
-- sets a transaction-local flag and the trigger also requires the role running it to be the function's owner. Every purge writes one audit entry of its own
-- ("audit_log.purge": how many were removed, the retention in force), which is newer than anything it removed. Entries of organizations that no longer exist go after 365 days.
-- Security events and request logs follow orgs.retention_days (the log worker's `retention` command), not this setting.

alter table public.orgs add column audit_retention_days int not null default 365 check (audit_retention_days between 90 and 3650);
grant update (audit_retention_days) on public.orgs to authenticated;   -- the orgs_update policy still limits this to owners and admins

create or replace function private.audit_log_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and current_setting('gateway.audit_purge', true) = 'on'
     and current_user = (select pg_get_userbyid(p.proowner) from pg_proc p where p.oid = 'private.purge_audit_log()'::regprocedure) then
    return old;   -- only the retention function, running as its owner, may remove an entry
  end if;
  raise exception 'audit_log is append-only';
end $$;
-- (the function is referenced by name inside the trigger function, so it has to exist before the trigger function runs, not before it is created)

create function private.purge_audit_log() returns bigint
language plpgsql security definer set search_path = '' as $$
declare o record; n bigint; total bigint := 0;
begin
  perform set_config('gateway.audit_purge', 'on', true);
  for o in select id, audit_retention_days from public.orgs loop
    delete from public.audit_log where org_id = o.id and ts < now() - make_interval(days => o.audit_retention_days);
    get diagnostics n = row_count;
    total := total + n;
    if n > 0 then
      insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
      values (o.id, null, 'audit_log.purge', 'audit_log', null, jsonb_build_object('deleted', n, 'retention_days', o.audit_retention_days));
    end if;
  end loop;
  delete from public.audit_log a where a.ts < now() - interval '365 days' and not exists (select 1 from public.orgs g where g.id = a.org_id);   -- organizations that were deleted
  get diagnostics n = row_count;
  total := total + n;
  perform set_config('gateway.audit_purge', 'off', true);
  return total;
end $$;
revoke all on function private.purge_audit_log() from public, anon, authenticated;

create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule('audit-log-purge', '41 3 * * *', 'select private.purge_audit_log()');
