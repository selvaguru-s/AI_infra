-- Post-Phase-4 M1: the "security_unchecked" alert rule ("security checks are not running"). It fires when, of the requests that needed a MODEL security check in the
-- last window_minutes, more than max_unchecked_pct percent had a check that could not run (the sidecar was down, slow, busy or missing), and at least min_requests did.
--   params: {"max_unchecked_pct": 10, "window_minutes": 15, "min_requests": 10}
-- With a guardrail that fails OPEN a dead sidecar lets everything through unchecked and nothing else tells the owner; this rule does. Evaluated by the alert worker like the
-- other polled rules (one open alert at a time, resolves by itself, delivers to the rule's channels).

alter table public.alert_rules drop constraint alert_rules_type_check;
alter table public.alert_rules add constraint alert_rules_type_check check (type in ('budget','spend_anomaly','error_rate','latency','provider_outage','quality_drop','suggestion','security_spike','security_unchecked'));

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
  elsif new.type = 'security_spike' then
    if coalesce((p ->> 'multiplier')::numeric, 0) not between 1.5 and 1000 or coalesce((p ->> 'min_blocked')::int, 0) not between 1 and 1000000
       or coalesce((p ->> 'window_minutes')::int, 0) not between 5 and 240 then
      raise exception 'security_spike needs "multiplier" (1.5-1000), "min_blocked" (1-1000000) and "window_minutes" (5-240)' using errcode = '22023';
    end if;
  elsif new.type = 'security_unchecked' then
    if coalesce((p ->> 'max_unchecked_pct')::numeric, 0) not between 1 and 100 or coalesce((p ->> 'window_minutes')::int, 0) not between 5 and 240
       or coalesce((p ->> 'min_requests')::int, 0) not between 1 and 1000000 then
      raise exception 'security_unchecked needs "max_unchecked_pct" (1-100), "window_minutes" (5-240) and "min_requests" (1-1000000)' using errcode = '22023';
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
