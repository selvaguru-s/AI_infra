-- Module 2.5: alerting. Rules (per org, optionally one project), notification channels, alerts (fired/resolved) and the
-- delivery queue. Only the alert worker (service key) writes alerts and deliveries; owners/admins manage rules and channels.

-- ---------- channels ----------
create table public.alert_channels (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  type text not null check (type in ('email','slack','webhook')),
  name text not null check (length(name) between 1 and 120),
  target text not null check (length(target) between 3 and 2048),   -- email address, or the Slack / webhook URL
  secret text not null default encode(extensions.gen_random_bytes(24), 'hex'),  -- webhook: HMAC signing key (header X-Gateway-Signature)
  enabled boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint alert_channels_target_ok check (
    (type = 'email' and target ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') or
    (type = 'slack' and target ~ '^https://hooks\.slack\.com/') or
    (type = 'webhook' and target ~ '^https?://[^\s]+$'))
);
create index alert_channels_org_idx on public.alert_channels (org_id);

-- ---------- rules ----------
create table public.alert_rules (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  project_id uuid,
  name text not null check (length(name) between 1 and 120),
  type text not null check (type in ('budget','spend_anomaly','error_rate','latency')),
  params jsonb not null default '{}',
  channel_ids uuid[] not null default '{}',
  enabled boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (org_id, project_id) references public.projects (org_id, id) on delete cascade
);
create index alert_rules_org_idx on public.alert_rules (org_id);

-- ---------- alerts + deliveries (written by the worker only) ----------
create table public.alerts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  rule_id uuid not null references public.alert_rules(id) on delete cascade,
  type text not null,
  severity text not null check (severity in ('info','warning','critical')),
  title text not null,
  details jsonb not null default '{}',
  dedupe_key text not null default '',           -- one OPEN alert per (rule, dedupe_key): a condition that stays true fires once
  fired_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolve_at timestamptz                          -- budget alerts end with their period
);
create unique index alerts_one_open_idx on public.alerts (rule_id, dedupe_key) where resolved_at is null;
create index alerts_org_fired_idx on public.alerts (org_id, fired_at desc);

create table public.alert_deliveries (
  id uuid primary key default gen_random_uuid(),
  alert_id uuid not null references public.alerts(id) on delete cascade,
  channel_id uuid not null references public.alert_channels(id) on delete cascade,
  org_id uuid not null references public.orgs(id) on delete cascade,
  event text not null check (event in ('fired','resolved')),
  status text not null default 'pending' check (status in ('pending','sent','failed','skipped')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (alert_id, channel_id, event)
);
create index alert_deliveries_due_idx on public.alert_deliveries (next_attempt_at) where status = 'pending';

-- ---------- validation ----------
create function private.alert_rule_check() returns trigger language plpgsql security definer set search_path = '' as $$
declare p jsonb := new.params; t int; n numeric;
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
  end if;
  if array_length(new.channel_ids, 1) > 20 then raise exception 'at most 20 channels per rule' using errcode = '22023'; end if;
  if exists (select 1 from unnest(new.channel_ids) c where not exists (select 1 from public.alert_channels ch where ch.id = c and ch.org_id = new.org_id)) then
    raise exception 'a channel does not belong to this organization' using errcode = '22023';
  end if;
  return new;
end $$;
revoke all on function private.alert_rule_check() from public, anon, authenticated;
create trigger alert_rules_check before insert or update on public.alert_rules for each row execute function private.alert_rule_check();

create function private.alert_caps() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'alert_rules' and (select count(*) from public.alert_rules where org_id = new.org_id) >= 100 then raise exception 'at most 100 alert rules per organization' using errcode = '54000'; end if;
  if tg_table_name = 'alert_channels' and (select count(*) from public.alert_channels where org_id = new.org_id) >= 20 then raise exception 'at most 20 notification channels per organization' using errcode = '54000'; end if;
  return new;
end $$;
revoke all on function private.alert_caps() from public, anon, authenticated;
create trigger alert_rules_cap before insert on public.alert_rules for each row execute function private.alert_caps();
create trigger alert_channels_cap before insert on public.alert_channels for each row execute function private.alert_caps();

-- ---------- RLS ----------
alter table public.alert_channels enable row level security; alter table public.alert_channels force row level security;
alter table public.alert_rules enable row level security;    alter table public.alert_rules force row level security;
alter table public.alerts enable row level security;         alter table public.alerts force row level security;
alter table public.alert_deliveries enable row level security; alter table public.alert_deliveries force row level security;
revoke all on public.alert_channels, public.alert_rules, public.alerts, public.alert_deliveries from anon, authenticated;
grant select, insert, delete on public.alert_channels to authenticated;
grant update (name, target, enabled) on public.alert_channels to authenticated;
grant select, insert, delete on public.alert_rules to authenticated;
grant update (name, project_id, params, channel_ids, enabled) on public.alert_rules to authenticated;
grant select on public.alerts, public.alert_deliveries to authenticated;

create policy alert_channels_select on public.alert_channels for select to authenticated using (private.has_role(org_id, array['owner','admin']));
create policy alert_channels_insert on public.alert_channels for insert to authenticated with check (private.has_role(org_id, array['owner','admin']) and created_by = (select auth.uid()));
create policy alert_channels_update on public.alert_channels for update to authenticated using (private.has_role(org_id, array['owner','admin'])) with check (private.has_role(org_id, array['owner','admin']));
create policy alert_channels_delete on public.alert_channels for delete to authenticated using (private.has_role(org_id, array['owner','admin']));
create policy alert_rules_select on public.alert_rules for select to authenticated using (private.has_role(org_id, array['owner','admin','developer','analyst']));
create policy alert_rules_insert on public.alert_rules for insert to authenticated with check (private.has_role(org_id, array['owner','admin']) and created_by = (select auth.uid()));
create policy alert_rules_update on public.alert_rules for update to authenticated using (private.has_role(org_id, array['owner','admin'])) with check (private.has_role(org_id, array['owner','admin']));
create policy alert_rules_delete on public.alert_rules for delete to authenticated using (private.has_role(org_id, array['owner','admin']));
create policy alerts_select on public.alerts for select to authenticated using (private.has_role(org_id, array['owner','admin','developer','analyst']));
create policy alert_deliveries_select on public.alert_deliveries for select to authenticated using (private.has_role(org_id, array['owner','admin']));

-- ---------- default rules for every organization (the plan's default triggers) ----------
create function private.default_alert_rules(p_org uuid) returns void language sql security definer set search_path = '' as $$
  insert into public.alert_rules (org_id, name, type, params) values
    (p_org, 'Budget thresholds', 'budget', '{"thresholds":[50,80,100]}'),
    (p_org, 'Spend anomaly (3x the 7-day average)', 'spend_anomaly', '{"multiplier":3,"min_hourly_usd":0.5}'),
    (p_org, 'Error rate above 5% for 5 minutes', 'error_rate', '{"threshold_pct":5,"window_minutes":5,"min_requests":20}'),
    (p_org, 'Latency p95 above 10 s for 10 minutes', 'latency', '{"p95_ms":10000,"window_minutes":10,"min_requests":20}');
$$;
revoke all on function private.default_alert_rules(uuid) from public, anon, authenticated;
create function private.orgs_default_alerts() returns trigger language plpgsql security definer set search_path = '' as $$
begin perform private.default_alert_rules(new.id); return new; end $$;
revoke all on function private.orgs_default_alerts() from public, anon, authenticated;
create trigger orgs_default_alert_rules after insert on public.orgs for each row execute function private.orgs_default_alerts();
select private.default_alert_rules(o.id) from public.orgs o where not exists (select 1 from public.alert_rules r where r.org_id = o.id);
