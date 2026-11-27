-- Module F14 (Phase 5): the shadow test. A background worker replays a small sample of the project's COLLECTED traffic (the requests the model it replaces answered)
-- against the own model after the fact, and a judge compares the two answers (win / tie / loss). Nothing is added to the request path: it works from what was
-- collected, with the project's eval key, so the calls are billed to the customer's credit like any evaluation (decision 2026-11-27), limited by a daily cap.
--   * own_model_shadow_results: one row per replayed request. Members READ their org's rows; only the worker (service role) writes.
--   * own_model_requests: shadow_enabled, shadow_rate (default 2%), shadow_daily_cap (default 100 a day), shadow_cursor (the newest collected sample already looked at).
--   * private.own_model_shadow_calc: the numbers for both apps. public.own_model_shadow (members) and platform_set_own_model_shadow (operator).

create table public.own_model_shadow_results (
  id               bigint generated always as identity primary key,
  org_id           uuid not null references public.orgs (id) on delete cascade,
  request_id       uuid not null references public.own_model_requests (id) on delete cascade,
  sample_request_id text not null check (length(sample_request_id) <= 64),
  question         text check (length(question) <= 4000),
  original_answer  text check (length(original_answer) <= 20000),
  own_answer       text check (length(own_answer) <= 20000),
  score            numeric(4, 3) check (score between 0 and 1),
  verdict          text check (verdict in ('win', 'tie', 'loss')),
  error            text check (length(error) <= 1000),         -- the own model could not answer
  judge_error      text check (length(judge_error) <= 1000),   -- the judge's reply was unusable
  own_cost_usd     numeric(18, 8) not null default 0 check (own_cost_usd >= 0),
  judge_cost_usd   numeric(18, 8) not null default 0 check (judge_cost_usd >= 0),
  latency_ms       int check (latency_ms >= 0),
  created_at       timestamptz not null default now(),
  unique (request_id, sample_request_id)
);
create index own_model_shadow_request on public.own_model_shadow_results (request_id, id desc);
create index own_model_shadow_org on public.own_model_shadow_results (org_id);
alter table public.own_model_shadow_results enable row level security; alter table public.own_model_shadow_results force row level security;
revoke all on public.own_model_shadow_results from anon, authenticated;
grant select on public.own_model_shadow_results to authenticated;
create policy own_model_shadow_select on public.own_model_shadow_results for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));

alter table public.own_model_requests
  add column shadow_enabled boolean not null default true,
  add column shadow_rate numeric(5, 4) not null default 0.02 check (shadow_rate > 0 and shadow_rate <= 1),
  add column shadow_daily_cap int not null default 100 check (shadow_daily_cap between 1 and 5000),
  add column shadow_cursor timestamptz;

-- the numbers: counts by verdict (errors apart), the share that was as good or better, today's use against the cap, what it cost
create function private.own_model_shadow_calc(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r public.own_model_requests; v jsonb;
begin
  select * into r from public.own_model_requests where id = p_request;
  if not found then return null; end if;
  select jsonb_build_object(
    'judged', count(*) filter (where verdict is not null), 'wins', count(*) filter (where verdict = 'win'), 'ties', count(*) filter (where verdict = 'tie'), 'losses', count(*) filter (where verdict = 'loss'),
    'errors', count(*) filter (where error is not null or judge_error is not null),
    'today', count(*) filter (where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'),
    'cost_usd', coalesce(sum(own_cost_usd + judge_cost_usd), 0), 'since', min(created_at), 'avg_score', round(avg(score), 3))
    into v from public.own_model_shadow_results where request_id = p_request;
  return v || jsonb_build_object('enabled', r.shadow_enabled, 'rate', r.shadow_rate, 'daily_cap', r.shadow_daily_cap, 'active', r.status in ('delivered', 'live') and r.shadow_enabled,
                                 'judge_model', r.judge_model, 'source_model', r.source_model);
end $$;
revoke all on function private.own_model_shadow_calc(uuid) from public, anon, authenticated;

create function private.own_model_shadow_for_member(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.own_model_requests where id = p_request;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin', 'developer', 'analyst']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return private.own_model_shadow_calc(p_request);
end $$;
revoke all on function private.own_model_shadow_for_member(uuid) from public, anon;
grant execute on function private.own_model_shadow_for_member(uuid) to authenticated;
create function public.own_model_shadow(p_request uuid) returns jsonb language sql stable security invoker set search_path = '' as $$ select private.own_model_shadow_for_member(p_request) $$;
revoke all on function public.own_model_shadow(uuid) from public, anon;
grant execute on function public.own_model_shadow(uuid) to authenticated;

-- the operator's controls
create function private.platform_set_own_model_shadow(p_request uuid, p_enabled boolean, p_rate numeric, p_cap int) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests;
begin
  perform private.platform_guard();
  if p_enabled is null or p_rate is null or p_cap is null then raise exception 'send on or off, a rate and a daily cap' using errcode = '22023'; end if;
  if p_rate <= 0 or p_rate > 1 then raise exception 'the share of requests to replay is more than 0 and at most 1 (0.02 is 2%%)' using errcode = '22023'; end if;
  if p_cap < 1 or p_cap > 5000 then raise exception 'the daily cap is from 1 to 5000 replays a day' using errcode = '22023'; end if;
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status not in ('training', 'delivered', 'live') then raise exception 'the shadow test only runs for a model that is delivered or live (this request is %)', r.status using errcode = 'P0001'; end if;
  update public.own_model_requests set shadow_enabled = p_enabled, shadow_rate = p_rate, shadow_daily_cap = p_cap, updated_at = now() where id = r.id returning * into r;
  return r;
end $$;
revoke all on function private.platform_set_own_model_shadow(uuid, boolean, numeric, int) from public, anon;
grant execute on function private.platform_set_own_model_shadow(uuid, boolean, numeric, int) to authenticated;
create function public.platform_set_own_model_shadow(p_request uuid, p_enabled boolean, p_rate numeric, p_cap int) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_set_own_model_shadow(p_request, p_enabled, p_rate, p_cap) $$;
revoke all on function public.platform_set_own_model_shadow(uuid, boolean, numeric, int) from public, anon;
grant execute on function public.platform_set_own_model_shadow(uuid, boolean, numeric, int) to authenticated;

-- the operator's request page also gets the shadow numbers
create or replace function private.platform_get_own_model(p_request uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_report jsonb; v_train jsonb; v_held jsonb;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.dataset_id is not null then
    select d.report into v_report from public.datasets d where d.id = r.dataset_id;
    select coalesce(jsonb_agg(jsonb_build_object('messages', i.input_messages, 'answer', coalesce(nullif(i.expected_answer, ''), i.original_answer))), '[]') into v_train
      from (select * from public.dataset_items where dataset_id = r.dataset_id and included and not held_out and nullif(btrim(coalesce(nullif(expected_answer, ''), original_answer)), '') is not null order by created_at, id limit 5) i;
    select coalesce(jsonb_agg(jsonb_build_object('messages', i.input_messages, 'answer', coalesce(nullif(i.expected_answer, ''), i.original_answer))), '[]') into v_held
      from (select * from public.dataset_items where dataset_id = r.dataset_id and included and held_out and nullif(btrim(coalesce(nullif(expected_answer, ''), original_answer)), '') is not null order by created_at, id limit 2) i;
  end if;
  return jsonb_build_object(
    'request', to_jsonb(r) || jsonb_build_object('org_name', (select name from public.orgs where id = r.org_id), 'project_name', (select name from public.projects where id = r.project_id),
                                                 'customer_email', (select email from auth.users where id = r.created_by)),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'from_status', e.from_status, 'to_status', e.to_status, 'actor_kind', e.actor_kind, 'note', e.note, 'created_at', e.created_at) order by e.id), '[]')
                 from public.own_model_events e where e.request_id = r.id),
    'suggested', (select jsonb_build_object('train_price_usd_per_1k', b.train_price_usd_per_1k, 'input_price_per_1m', b.input_price_per_1m, 'output_price_per_1m', b.output_price_per_1m) from public.tunable_base_models b where b.id = r.base_model_id),
    'selfhost_providers', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'display_name', p.display_name, 'enabled', p.enabled) order by p.sort, p.id), '[]') from public.providers p where p.adapter = 'selfhost'),
    'gate', private.own_model_gate_calc(r.id) || jsonb_build_object('overridden_at', r.gate_overridden_at, 'override_reason', r.gate_override_reason, 'overridden_by_email', (select email from auth.users where id = r.gate_overridden_by)),
    'judge_models', (select coalesce(jsonb_agg(m.public_name order by m.public_name), '[]') from public.models m where m.owner_org_id is null and m.enabled and coalesce((m.capabilities ->> 'chat')::boolean, false)),
    'shadow', private.own_model_shadow_calc(r.id),
    'dataset_available', r.dataset_id is not null,
    'report', v_report,
    'preview', jsonb_build_object('train', coalesce(v_train, '[]'), 'held_out', coalesce(v_held, '[]')),
    'can_export', r.dataset_id is not null and r.status in ('quoted', 'accepted', 'training'),
    'exports', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.created_at, 'actor_email', u.email, 'part', x.part, 'row_count', x.row_count) order by x.id desc), '[]')
                  from (select * from public.own_model_exports where request_id = r.id order by id desc limit 30) x left join auth.users u on u.id = x.actor));
end $$;
