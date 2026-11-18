-- Module 3.14b-2: (1) canary trials ("Try on 10% of traffic"), (2) the weekly model suggestions, (3) the "suggestion" alert rule.
--
-- canary_trials: one row per trial of a cheaper/better model on a share of one project's traffic. The trial owns a split rule (3.14b-1) and two
--   quality monitors (the candidate's traffic and the current model's), so after about a week the dashboard can compare their scores; the user
--   then APPLIES (the rule becomes a normal 100% rule) or DISCARDS (rule and monitors are removed). Nothing is switched silently (D8).
-- model_suggestions: what the weekly job found (same rules as the Recommendations page). Written by the job (service role); users read them and
--   may only change `status` (seen / dismissed). A "suggestion" alert rule is active while a project has suggestions with status 'new'.

create table public.canary_trials (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references public.orgs(id) on delete cascade,
  project_id          uuid not null references public.projects(id) on delete cascade,
  rule_id             uuid references public.model_rules(id) on delete set null,
  requested           text not null check (private.valid_model_name(requested)),
  current_model       text not null check (private.valid_model_name(current_model)),
  candidate           text not null check (private.valid_model_name(candidate)),
  split_pct           smallint not null default 10 check (split_pct between 1 and 99),
  canary_monitor_id   uuid references public.quality_monitors(id) on delete set null,
  baseline_monitor_id uuid references public.quality_monitors(id) on delete set null,
  status              text not null default 'running' check (status in ('running', 'applied', 'discarded')),
  note                text check (length(note) <= 500),
  started_at          timestamptz not null default now(),
  ended_at            timestamptz,
  created_by          uuid default auth.uid() references auth.users(id) on delete set null,
  check ((status = 'running') = (ended_at is null)),
  check (candidate <> current_model)
);
create unique index canary_trials_one_running on public.canary_trials (project_id, requested) where status = 'running';
create index canary_trials_org on public.canary_trials (org_id, started_at desc);

create function private.canary_trials_guard() returns trigger language plpgsql security definer set search_path = '' as $$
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
                           or new.current_model <> old.current_model or new.started_at <> old.started_at) then
    raise exception 'a trial''s models and project cannot be changed' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and old.status <> 'running' and new.status is distinct from old.status then
    raise exception 'a finished trial cannot be reopened' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger canary_trials_guard before insert or update on public.canary_trials for each row execute function private.canary_trials_guard();

alter table public.canary_trials enable row level security;
alter table public.canary_trials force row level security;
revoke all on public.canary_trials from anon, authenticated;
grant select, insert, update on public.canary_trials to authenticated;  -- no delete: a trial is a record of what was tried
create policy canary_trials_select on public.canary_trials for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy canary_trials_insert on public.canary_trials for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy canary_trials_update on public.canary_trials for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create trigger canary_trials_audit after insert or update on public.canary_trials for each row execute function private.audit_row();

create table public.model_suggestions (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.orgs(id) on delete cascade,
  project_id      uuid not null references public.projects(id) on delete cascade,
  use_case        text not null,                                   -- '' = no label (general)
  model           text not null check (private.valid_model_name(model)),            -- the model in use
  requested       text not null check (private.valid_model_name(requested)),        -- the name apps send
  option_model    text not null check (private.valid_model_name(option_model)),     -- the suggestion
  kind            text not null check (kind in ('cheaper', 'better')),
  savings_usd     numeric(14, 6) not null,                         -- per month; negative when a better model costs a little more
  savings_pct     numeric(7, 4) not null,
  quality         numeric(5, 4) not null check (quality between 0 and 1),
  current_quality numeric(5, 4) not null check (current_quality between 0 and 1),
  measured        boolean not null,
  status          text not null default 'new' check (status in ('new', 'seen', 'dismissed', 'applied')),
  first_seen      timestamptz not null default now(),
  last_seen       timestamptz not null default now(),             -- the last weekly run that still found it
  updated_at      timestamptz not null default now(),
  unique (project_id, use_case, model, option_model)
);
create index model_suggestions_org on public.model_suggestions (org_id, status);

create function private.model_suggestions_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
    raise exception 'project belongs to another organization' using errcode = '23514';
  end if;
  new.updated_at := clock_timestamp();
  return new;
end $$;
create trigger model_suggestions_guard before insert or update on public.model_suggestions for each row execute function private.model_suggestions_guard();

alter table public.model_suggestions enable row level security;
alter table public.model_suggestions force row level security;
revoke all on public.model_suggestions from anon, authenticated;
grant select on public.model_suggestions to authenticated;
grant update (status) on public.model_suggestions to authenticated;     -- seen / dismissed / applied; everything else is the job's
create policy model_suggestions_select on public.model_suggestions for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy model_suggestions_update on public.model_suggestions for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));

-- the "suggestion" alert rule: active while the project (or the org) has suggestions nobody has looked at
alter table public.alert_rules drop constraint alert_rules_type_check;
alter table public.alert_rules add constraint alert_rules_type_check check (type in ('budget','spend_anomaly','error_rate','latency','provider_outage','quality_drop','suggestion'));

create or replace function private.alert_rule_check() returns trigger language plpgsql security definer set search_path = '' as $$
declare p jsonb := new.params;
begin
  new.updated_at := clock_timestamp();
  if new.type = 'budget' then
    if jsonb_typeof(p -> 'thresholds') is distinct from 'array' or jsonb_array_length(p -> 'thresholds') not between 1 and 5
       or exists (select 1 from jsonb_array_elements(p -> 'thresholds') e where jsonb_typeof(e) <> 'number' or (e #>> '{}')::numeric not between 1 and 100) then
      raise exception 'budget rules need "thresholds": 1-5 percentages between 1 and 100' using errcode = '22023';
    end if;
  elsif new.type = 'spend_anomaly' then
    if coalesce((p ->> 'multiplier')::numeric, 0) not between 1.5 and 100 or coalesce((p ->> 'min_hourly_usd')::numeric, -1) not between 0 and 1000000 then
      raise exception 'spend_anomaly needs "multiplier" (1.5-100) and "min_hourly_usd" (0-1000000)' using errcode = '22023';
    end if;
  elsif new.type = 'error_rate' then
    if coalesce((p ->> 'threshold_pct')::numeric, 0) not between 0.1 and 100 or coalesce((p ->> 'window_minutes')::int, 0) not between 1 and 60
       or coalesce((p ->> 'min_requests')::int, 0) not between 1 and 1000000 then
      raise exception 'error_rate needs "threshold_pct" (0.1-100), "window_minutes" (1-60) and "min_requests" (1-1000000)' using errcode = '22023';
    end if;
  elsif new.type = 'latency' then
    if coalesce((p ->> 'p95_ms')::int, 0) not between 1 and 600000 or coalesce((p ->> 'window_minutes')::int, 0) not between 1 and 60
       or coalesce((p ->> 'min_requests')::int, 0) not between 1 and 1000000 then
      raise exception 'latency needs "p95_ms" (1-600000), "window_minutes" (1-60) and "min_requests" (1-1000000)' using errcode = '22023';
    end if;
  elsif new.type = 'provider_outage' then
    if coalesce(p ->> 'min_status', 'outage') not in ('outage', 'degraded') or coalesce(p ->> 'provider', '') !~ '^[a-z0-9_-]{0,40}$' then
      raise exception 'provider_outage takes "min_status" (outage or degraded) and an optional "provider" id' using errcode = '22023';
    end if;
  elsif new.type = 'quality_drop' then
    if coalesce((p ->> 'drop')::numeric, 0) not between 0.01 and 1 or coalesce((p ->> 'window_days')::int, 0) not between 1 and 30
       or coalesce((p ->> 'min_scores')::int, 0) not between 1 and 1000000 or coalesce(p ->> 'model', '') !~ '^[a-z0-9@._:/-]{0,200}$' then
      raise exception 'quality_drop needs "drop" (0.01-1), "window_days" (1-30), "min_scores" (1-1000000) and an optional "model"' using errcode = '22023';
    end if;
  elsif new.type = 'suggestion' then
    if coalesce((p ->> 'min_savings_usd')::numeric, -1) not between 0 and 1000000 then
      raise exception 'suggestion needs "min_savings_usd" (0-1000000): the smallest monthly saving worth an alert' using errcode = '22023';
    end if;
  end if;
  if array_length(new.channel_ids, 1) > 20 then raise exception 'at most 20 channels per rule' using errcode = '22023'; end if;
  if exists (select 1 from unnest(new.channel_ids) c where not exists (select 1 from public.alert_channels ch where ch.id = c and ch.org_id = new.org_id)) then
    raise exception 'a channel does not belong to this organization' using errcode = '22023';
  end if;
  return new;
end $$;
