-- Module 2.7: the "provider outage" alert (plan: "Provider outage | circuit breaker open on a route | Status page, Slack").
-- A rule fires one alert per provider whose public status reaches `min_status` (default: outage) and resolves it when the
-- provider recovers. Params: {"min_status":"outage"|"degraded", "provider":"openai" (optional: only this provider)}.
alter table public.alert_rules drop constraint alert_rules_type_check;
alter table public.alert_rules add constraint alert_rules_type_check check (type in ('budget','spend_anomaly','error_rate','latency','provider_outage'));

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
  end if;
  if array_length(new.channel_ids, 1) > 20 then raise exception 'at most 20 channels per rule' using errcode = '22023'; end if;
  if exists (select 1 from unnest(new.channel_ids) c where not exists (select 1 from public.alert_channels ch where ch.id = c and ch.org_id = new.org_id)) then
    raise exception 'a channel does not belong to this organization' using errcode = '22023';
  end if;
  return new;
end $$;

create or replace function private.default_alert_rules(p_org uuid) returns void language sql security definer set search_path = '' as $$
  insert into public.alert_rules (org_id, name, type, params) values
    (p_org, 'Budget thresholds', 'budget', '{"thresholds":[50,80,100]}'),
    (p_org, 'Spend anomaly (3x the 7-day average)', 'spend_anomaly', '{"multiplier":3,"min_hourly_usd":0.5}'),
    (p_org, 'Error rate above 5% for 5 minutes', 'error_rate', '{"threshold_pct":5,"window_minutes":5,"min_requests":20}'),
    (p_org, 'Latency p95 above 10 s for 10 minutes', 'latency', '{"p95_ms":10000,"window_minutes":10,"min_requests":20}'),
    (p_org, 'Provider outage', 'provider_outage', '{"min_status":"outage"}');
$$;

-- existing organizations get the new default rule too (they already have the other four)
insert into public.alert_rules (org_id, name, type, params)
select o.id, 'Provider outage', 'provider_outage', '{"min_status":"outage"}' from public.orgs o
where not exists (select 1 from public.alert_rules r where r.org_id = o.id and r.type = 'provider_outage');
