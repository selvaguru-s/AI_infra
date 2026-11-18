-- Module 3.14b-2: the start time of a trial cannot be changed by a signed-in user; the service role (tests, repairs) may.
create or replace function private.canary_trials_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
    raise exception 'project belongs to another organization' using errcode = '23514';
  end if;
  if new.rule_id is not null and not exists (select 1 from public.model_rules r where r.id = new.rule_id and r.org_id = new.org_id) then
    raise exception 'rule belongs to another organization' using errcode = '23514';
  end if;
  if exists (select 1 from public.quality_monitors m where m.id in (new.canary_monitor_id, new.baseline_monitor_id) and (m.org_id <> new.org_id or m.project_id <> new.project_id)) then
    raise exception 'monitor belongs to another organization or project' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and (new.org_id <> old.org_id or new.project_id <> old.project_id or new.requested <> old.requested or new.candidate <> old.candidate
                           or new.current_model <> old.current_model or (new.started_at <> old.started_at and auth.uid() is not null)) then
    raise exception 'a trial''s models and project cannot be changed' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and old.status <> 'running' and new.status is distinct from old.status then
    raise exception 'a finished trial cannot be reopened' using errcode = '23514';
  end if;
  return new;
end $$;
