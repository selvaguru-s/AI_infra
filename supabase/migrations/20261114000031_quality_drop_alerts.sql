-- Module 3.10b: the "quality drop" alert. A rule compares the average judge score of the last `window_days` days with the average of the
-- `window_days` before that, over the scores monitors recorded (ClickHouse gateway.quality_scores), and fires when the average fell by
-- more than `drop`. Both windows need at least `min_scores` scores, so a quiet project never alerts on noise.
-- Params: {"drop": 0.05, "window_days": 7, "min_scores": 30, "model": "gpt-5-mini" (optional)}. The project scope is the rule's own.
alter table public.alert_rules drop constraint alert_rules_type_check;
alter table public.alert_rules add constraint alert_rules_type_check check (type in ('budget','spend_anomaly','error_rate','latency','provider_outage','quality_drop'));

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
  end if;
  if array_length(new.channel_ids, 1) > 20 then raise exception 'at most 20 channels per rule' using errcode = '22023'; end if;
  if exists (select 1 from unnest(new.channel_ids) c where not exists (select 1 from public.alert_channels ch where ch.id = c and ch.org_id = new.org_id)) then
    raise exception 'a channel does not belong to this organization' using errcode = '22023';
  end if;
  return new;
end $$;
