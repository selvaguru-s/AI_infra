-- Phase 4 P1: the audit log records what PEOPLE (and the system on their behalf) change, not worker bookkeeping.
-- Before this, private.audit_row wrote a row for every UPDATE, so the quality monitor worker (scan cursor, lease, last run,
-- every minute), the eval worker (progress, heartbeat) and dataset size/report refreshes filled the log (about 23k of 32k rows
-- on the dev project). Now an UPDATE is recorded only when a column outside the table's bookkeeping list changed,
-- the same rule private.audit_api_key already uses for api_keys.last_used_at. Inserts and deletes are always recorded.
-- Existing rows stay: audit_log is append-only. Same function name and signature, so every trigger keeps using it.

create or replace function private.audit_row() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  r jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
  v_skip text[];
  v_changed text[];
begin
  if tg_op = 'UPDATE' then
    v_skip := case tg_table_name
      when 'quality_monitors' then array['scan_cursor', 'last_run_at', 'lease_until', 'status', 'status_note']
      when 'eval_runs' then array['status', 'progress_done', 'progress_total', 'totals', 'error', 'started_at', 'finished_at', 'heartbeat_at']
      when 'datasets' then array['size', 'report']
      else array[]::text[] end;
    select coalesce(array_agg(k order by k), '{}') into v_changed
      from jsonb_object_keys(to_jsonb(new)) k
      where not (k = any (v_skip)) and to_jsonb(new) -> k is distinct from to_jsonb(old) -> k;
    if cardinality(v_changed) = 0 then return null; end if;   -- bookkeeping only, or nothing changed
  end if;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values ((case when tg_table_name = 'orgs' then r ->> 'id' else r ->> 'org_id' end)::uuid,
          (select auth.uid()), tg_table_name || '.' || lower(tg_op), tg_table_name,
          coalesce(r ->> 'id', r ->> 'user_id'),
          case when tg_table_name = 'org_members' then jsonb_build_object('role', r ->> 'role') else '{}' end);
  return null;
end $$;
revoke all on function private.audit_row() from public, anon, authenticated;
