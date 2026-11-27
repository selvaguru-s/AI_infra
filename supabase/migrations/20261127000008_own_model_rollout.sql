-- Module F15: the rollout of a live own model. A rollout is the existing canary machinery (3.14b): a split rule that sends a share of the requests for the
-- replaced model's name to the own model, plus a canary trial (two quality monitors) that records the two models' scores. This migration adds only what the
-- own model needs on top: (1) one function that STOPS a rollout (deletes every rule that sends traffic to the model, discards the running trial, pauses its
-- monitors), (2) a trigger that calls it whenever an own model is switched off or un-released (retired, failed, or switched off by an operator), so a rule
-- can never keep sending traffic to a model that is gone, (3) the rollout state for the request page, (4) the operator's "Stop the rollout".
-- No new table and no change to canary_trials: a trial belongs to the request by (project, requested = the replaced model, candidate = the own model's name).

-- the models a rollout points at are the customer's own models: the ones that belong to an own_model_requests row
create function private.own_model_rollout_stop(p_org uuid, p_model text, p_why text) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  -- close what is still running; its two monitors are paused (like discarding a trial)
  with t as (
    update public.canary_trials set status = 'discarded', ended_at = now(), note = left(p_why, 500)
     where org_id = p_org and candidate = p_model and status = 'running'
    returning canary_monitor_id, baseline_monitor_id)
  update public.quality_monitors m set enabled = false
   where m.id in (select canary_monitor_id from t union select baseline_monitor_id from t);
  -- a trial that was applied (100%) stays a record; say why its rule is gone
  update public.canary_trials set note = left(p_why, 500) where org_id = p_org and candidate = p_model and status = 'applied' and rule_id is not null;
  -- every rule that sends requests to this model, whoever made it and at whatever scope
  with d as (delete from public.model_rules where org_id = p_org and action = 'model' and target = p_model returning 1)
  select count(*) into n from d;
  return n;
end $$;
revoke all on function private.own_model_rollout_stop(uuid, text, text) from public, anon, authenticated;

create function private.own_model_rollout_on_off() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.owner_org_id is not null and ((old.enabled and not new.enabled) or (old.released and not new.released))
     and exists (select 1 from public.own_model_requests r where r.model_id = old.id) then
    perform private.own_model_rollout_stop(old.owner_org_id, old.public_name, 'Stopped automatically: the model was taken out of service.');
  end if;
  return null;
end $$;
revoke all on function private.own_model_rollout_on_off() from public, anon, authenticated;
create trigger models_own_rollout_off after update of enabled, released on public.models for each row execute function private.own_model_rollout_on_off();

-- ---------------------------------------------------------------- the state, for the request page
-- state: none | running (a canary share) | full (100%, the trial was applied) | paused (the rule exists but is switched off) | rules (rules made by hand send traffic; no trial)
create function private.own_model_rollout_calc(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r public.own_model_requests; v_name text; t public.canary_trials; ru public.model_rules; v_n int;
begin
  select * into r from public.own_model_requests where id = p_request;
  if not found then return null; end if;
  select m.public_name into v_name from public.models m where m.id = r.model_id;
  if v_name is null or r.status <> 'live' then
    return jsonb_build_object('state', 'none', 'model', v_name, 'requested', r.source_model, 'pct', 0);
  end if;
  select * into t from public.canary_trials c where c.org_id = r.org_id and c.project_id = r.project_id and c.candidate = v_name and c.rule_id is not null
   order by c.started_at desc limit 1;
  if found then
    select * into ru from public.model_rules x where x.id = t.rule_id;
    return jsonb_build_object('state', case when not ru.enabled then 'paused' when t.status = 'running' then 'running' else 'full' end,
                              'pct', case when ru.enabled then ru.split_pct else 0 end, 'since', t.started_at, 'trial_id', t.id, 'rule_id', ru.id,
                              'model', v_name, 'requested', r.source_model, 'rule_pct', ru.split_pct);
  end if;
  select count(*) into v_n from public.model_rules x where x.org_id = r.org_id and x.action = 'model' and x.target = v_name and x.enabled;
  return jsonb_build_object('state', case when v_n > 0 then 'rules' else 'none' end, 'pct', 0, 'model', v_name, 'requested', r.source_model, 'rules', v_n);
end $$;
revoke all on function private.own_model_rollout_calc(uuid) from public, anon, authenticated;

create function private.own_model_rollout_for_member(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.own_model_requests where id = p_request;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin', 'developer', 'analyst']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return private.own_model_rollout_calc(p_request);
end $$;
revoke all on function private.own_model_rollout_for_member(uuid) from public, anon;
grant execute on function private.own_model_rollout_for_member(uuid) to authenticated;
create function public.own_model_rollout(p_request uuid) returns jsonb language sql stable security invoker set search_path = '' as $$ select private.own_model_rollout_for_member(p_request) $$;
revoke all on function public.own_model_rollout(uuid) from public, anon;
grant execute on function public.own_model_rollout(uuid) to authenticated;

-- ---------------------------------------------------------------- roll back (the customer)
create function private.own_model_rollout_stop_member(p_request uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_name text; n int;
begin
  select * into r from public.own_model_requests where id = p_request;
  if not found or not private.has_role(r.org_id, array['owner', 'admin', 'developer']) then raise exception 'not allowed' using errcode = '42501'; end if;
  select m.public_name into v_name from public.models m where m.id = r.model_id;
  if v_name is null then raise exception 'this request has no model yet' using errcode = 'P0001'; end if;
  n := private.own_model_rollout_stop(r.org_id, v_name, 'Rolled back by a team member: requests for ' || r.source_model || ' go back to ' || r.source_model || '.');
  return jsonb_build_object('rules_removed', n);
end $$;
revoke all on function private.own_model_rollout_stop_member(uuid) from public, anon;
grant execute on function private.own_model_rollout_stop_member(uuid) to authenticated;
create function public.own_model_rollout_stop(p_request uuid) returns jsonb language sql security invoker set search_path = '' as $$ select private.own_model_rollout_stop_member(p_request) $$;
revoke all on function public.own_model_rollout_stop(uuid) from public, anon;
grant execute on function public.own_model_rollout_stop(uuid) to authenticated;

-- ---------------------------------------------------------------- the operator
create function private.platform_own_model_rollout(p_request uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  return private.own_model_rollout_calc(p_request);
end $$;
revoke all on function private.platform_own_model_rollout(uuid) from public, anon;
grant execute on function private.platform_own_model_rollout(uuid) to authenticated;
create function public.platform_own_model_rollout(p_request uuid) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_own_model_rollout(p_request) $$;
revoke all on function public.platform_own_model_rollout(uuid) from public, anon;
grant execute on function public.platform_own_model_rollout(uuid) to authenticated;

create function private.platform_stop_own_model_rollout(p_request uuid, p_note text default null) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_name text; n int;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  select m.public_name into v_name from public.models m where m.id = r.model_id;
  if v_name is null then raise exception 'this request has no model yet' using errcode = 'P0001'; end if;
  if length(coalesce(p_note, '')) > 300 then raise exception 'the note is at most 300 characters' using errcode = '22023'; end if;
  n := private.own_model_rollout_stop(r.org_id, v_name, 'Stopped by the operator' || coalesce(': ' || nullif(btrim(p_note), ''), '.'));
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (r.org_id, (select auth.uid()), 'own_model.rollout_stopped', 'own_model_requests', r.id::text, jsonb_build_object('rules_removed', n, 'note', nullif(btrim(p_note), '')));
  return jsonb_build_object('rules_removed', n);
end $$;
revoke all on function private.platform_stop_own_model_rollout(uuid, text) from public, anon;
grant execute on function private.platform_stop_own_model_rollout(uuid, text) to authenticated;
create function public.platform_stop_own_model_rollout(p_request uuid, p_note text default null) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_stop_own_model_rollout(p_request, p_note) $$;
revoke all on function public.platform_stop_own_model_rollout(uuid, text) from public, anon;
grant execute on function public.platform_stop_own_model_rollout(uuid, text) to authenticated;
