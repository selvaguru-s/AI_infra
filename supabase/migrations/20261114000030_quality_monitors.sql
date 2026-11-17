-- Module 3.10a: live quality monitors. A monitor samples a small share of a project's REAL traffic, has a judge model score the sampled
-- answers against a rubric, and records the scores (ClickHouse gateway.quality_scores) so quality can be tracked over time (3.10b).
--   - tenants (owners, admins, developers) set up a monitor; analysts read;
--   - the worker (service role) owns the run state: the scan cursor, the lease, the status and its note;
--   - a monitor never looks at traffic from before it was created (no back-fill), and judging stops when its daily budget is spent.

create table public.quality_monitors (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.orgs(id) on delete cascade,
  project_id       uuid not null references public.projects(id) on delete cascade,
  name             text not null check (length(btrim(name)) between 1 and 80),
  enabled          boolean not null default true,
  sample_rate      numeric(7, 6) not null default 0.01 check (sample_rate > 0 and sample_rate <= 1),   -- share of matching requests that are judged
  model            text check (model is null or private.valid_model_name(model)),                       -- filters: any that is set must match
  agent            text check (agent is null or agent ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  tag              text check (tag is null or tag ~ '^[A-Za-z0-9_.-]{1,40}=[^[:space:]]{1,100}$'),     -- key=value
  rubric_kind      text not null default 'correctness' check (rubric_kind in ('correctness', 'helpfulness', 'format_match', 'custom')),
  rubric_text      text not null check (length(btrim(rubric_text)) between 10 and 4000),                -- the instructions the judge gets (a copy)
  judge_model      text not null default 'gpt-5-mini' check (private.valid_model_name(judge_model)),
  daily_budget_usd numeric(12, 4) not null default 1 check (daily_budget_usd > 0),                       -- judging stops for the (UTC) day when this is spent
  seed             bigint not null default floor(random() * 2147483647)::bigint,                          -- makes the sample repeatable
  -- run state, written by the worker
  scan_cursor      timestamptz not null default now(),
  last_run_at      timestamptz,
  lease_until      timestamptz,
  status           text not null default 'ok' check (status in ('ok', 'paused_budget', 'no_bodies', 'error')),
  status_note      text check (length(status_note) <= 500),
  created_by       uuid default auth.uid() references auth.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index quality_monitors_org on public.quality_monitors (org_id);
create index quality_monitors_due on public.quality_monitors (last_run_at) where enabled;

create function private.quality_monitors_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
      raise exception 'project belongs to another organization' using errcode = '23514';
    end if;
    if (select count(*) from public.quality_monitors m where m.project_id = new.project_id) >= 5 then
      raise exception 'a project can have at most 5 monitors' using errcode = '23514';
    end if;
    if auth.uid() is not null then -- a tenant cannot pick the run state; monitoring starts now
      new.scan_cursor := now(); new.last_run_at := null; new.lease_until := null; new.status := 'ok'; new.status_note := null;
    end if;
  else
    if new.org_id <> old.org_id or new.project_id <> old.project_id then
      raise exception 'org and project cannot change' using errcode = '42501';
    end if;
    new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function private.quality_monitors_guard() from public, anon, authenticated;
create trigger quality_monitors_guard before insert or update on public.quality_monitors for each row execute function private.quality_monitors_guard();

-- The worker claims a monitor that is due (never run, or last run longer ago than p_every_seconds) and not leased by another worker.
-- FOR UPDATE SKIP LOCKED: two workers never run the same monitor. The lease expires by itself if a worker dies.
create function public.monitor_claim(p_worker text, p_every_seconds int default 30, p_lease_seconds int default 300) returns setof public.quality_monitors
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid;
begin
  select m.id into v_id from public.quality_monitors m
   where m.enabled
     and (m.last_run_at is null or m.last_run_at < now() - make_interval(secs => p_every_seconds))
     and (m.lease_until is null or m.lease_until < now())
   order by coalesce(m.last_run_at, 'epoch'::timestamptz)
   limit 1
   for update skip locked;
  if v_id is null then return; end if;
  return query update public.quality_monitors set lease_until = now() + make_interval(secs => p_lease_seconds) where id = v_id returning *;
end $$;
revoke all on function public.monitor_claim(text, int, int) from public, anon, authenticated;
grant execute on function public.monitor_claim(text, int, int) to service_role;

alter table public.quality_monitors enable row level security; alter table public.quality_monitors force row level security;
revoke all on public.quality_monitors from anon, authenticated;
grant select, insert, delete on public.quality_monitors to authenticated;
grant update (name, enabled, sample_rate, model, agent, tag, rubric_kind, rubric_text, judge_model, daily_budget_usd) on public.quality_monitors to authenticated;
create policy quality_monitors_select on public.quality_monitors for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy quality_monitors_insert on public.quality_monitors for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy quality_monitors_update on public.quality_monitors for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy quality_monitors_delete on public.quality_monitors for delete to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer']));
create trigger quality_monitors_audit after insert or update or delete on public.quality_monitors for each row execute function private.audit_row();
