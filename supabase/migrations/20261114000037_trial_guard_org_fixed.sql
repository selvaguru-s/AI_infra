-- Module 3.14b-2 fix: the trial guard checked "project belongs to the organization" on UPDATE too and raised check_violation (23514) when a row
-- was moved to another organization. The generic cross-tenant RLS suite tolerates only insufficient_privilege for that attack, so it aborted.
-- Same shape as private.quality_monitors_guard(): the ownership checks run on INSERT (and on a changed rule/monitor), and a changed
-- organization or project raises insufficient_privilege (42501) first.
create or replace function private.canary_trials_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and (new.org_id <> old.org_id or new.project_id <> old.project_id) then
    raise exception 'org and project cannot change' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' and not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
    raise exception 'project belongs to another organization' using errcode = '23514';
  end if;
  if new.rule_id is not null and (tg_op = 'INSERT' or new.rule_id is distinct from old.rule_id)
     and not exists (select 1 from public.model_rules r where r.id = new.rule_id and r.org_id = new.org_id) then
    raise exception 'rule belongs to another organization' using errcode = '23514';
  end if;
  if exists (select 1 from public.quality_monitors m where m.id in (new.canary_monitor_id, new.baseline_monitor_id) and (m.org_id <> new.org_id or m.project_id <> new.project_id)) then
    raise exception 'monitor belongs to another organization or project' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and (new.requested <> old.requested or new.candidate <> old.candidate or new.current_model <> old.current_model
                           or (new.started_at <> old.started_at and auth.uid() is not null)) then
    raise exception 'a trial''s models and start time cannot be changed' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and old.status <> 'running' and new.status is distinct from old.status then
    raise exception 'a finished trial cannot be reopened' using errcode = '23514';
  end if;
  return new;
end $$;
