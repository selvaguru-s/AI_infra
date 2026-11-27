-- Module F13 (Phase 5): the eval gate. A delivered own model is checked on the examples held back from training, against the model it replaces, BEFORE it is
-- released to the customer.
--   * models.released: false for a delivered own model. Enabled but unreleased, it is served to nobody except its organization's own eval system key (the
--     check), hidden from the Models page, lists and pickers (RLS and model_catalog). Going live releases it; retiring or failing switches it off.
--   * eval_runs.held_out_only: score only the held-out items (the rest is what the model was trained on).
--   * Delivery creates the check (an eval run: own model and the replaced model, judged by a public model the operator picks, standard correctness rubric,
--     a cost cap) and links it to the request. The cost is the customer's, like any evaluation (decision 2026-11-27).
--   * The gate: own average score - replaced model's average >= the request's tolerance (default -0.05). A request goes live only when the gate passed or an
--     operator overrode it with a written reason (audit log). A failed or errored check can be run again.

alter table public.models add column released boolean not null default true,
  add constraint models_unreleased_is_private check (released or owner_org_id is not null);
drop policy models_select on public.models;
create policy models_select on public.models for select to authenticated
  using (enabled and released and (owner_org_id is null or private.has_role(owner_org_id, array['owner','admin','developer','analyst'])));

alter table public.eval_runs add column held_out_only boolean not null default false;

alter table public.own_model_requests
  add column eval_run_id uuid references public.eval_runs (id) on delete set null,
  add column judge_model text check (judge_model is null or private.valid_model_name(judge_model)),
  add column gate_tolerance numeric(4, 3) not null default -0.05 check (gate_tolerance between -1 and 0),
  add column gate_override_reason text check (gate_override_reason is null or length(gate_override_reason) between 10 and 1000),
  add column gate_overridden_by uuid references auth.users (id) on delete set null,
  add column gate_overridden_at timestamptz;

create or replace function private.evals_guard() returns trigger language plpgsql security definer set search_path = '' as $$
declare ds public.datasets; n int;
begin
  if tg_table_name = 'eval_runs' then
    if tg_op = 'INSERT' then
      select * into ds from public.datasets d where d.id = new.dataset_id;
      if not found or ds.org_id <> new.org_id or ds.project_id <> new.project_id then
        raise exception 'dataset belongs to another organization or project' using errcode = '23514';
      end if;
      if exists (select 1 from unnest(new.candidates) c where not private.valid_model_name(c)) then
        raise exception 'invalid candidate model name' using errcode = '23514';
      end if;
      -- tenants always start a run queued; only the service role (auth.uid() is null) may create it otherwise
      if auth.uid() is not null and (new.status <> 'queued' or new.cancel_requested or new.progress_done <> 0 or new.started_at is not null or new.finished_at is not null) then
        raise exception 'a new run must be queued' using errcode = '23514';
      end if;
      select count(*) into n from public.dataset_items i where i.dataset_id = new.dataset_id and i.included and (not new.held_out_only or i.held_out);
      if n = 0 then raise exception '%', case when new.held_out_only then 'the dataset has no held-out items' else 'the dataset has no included items' end using errcode = '23514'; end if;
      new.progress_total := n * cardinality(new.candidates);
      update public.datasets set frozen = true where id = new.dataset_id and not frozen; -- the first evaluation freezes the dataset
    else
      if new.org_id <> old.org_id or new.project_id <> old.project_id or new.dataset_id <> old.dataset_id or new.candidates <> old.candidates
         or new.judge_model <> old.judge_model or new.rubric_kind <> old.rubric_kind or new.rubric_text <> old.rubric_text
         or new.compare_original <> old.compare_original or new.held_out_only <> old.held_out_only or new.estimate <> old.estimate or new.created_at <> old.created_at then
        raise exception 'a run''s setup cannot change' using errcode = '42501';
      end if;
      if old.status in ('done', 'cancelled', 'failed') and (new.status <> old.status or new.progress_done <> old.progress_done) then
        raise exception 'a finished run cannot change' using errcode = '23514';
      end if;
    end if;
  elsif tg_table_name = 'eval_results' then
    if not exists (select 1 from public.eval_runs r where r.id = new.run_id and r.org_id = new.org_id) then
      raise exception 'run belongs to another organization' using errcode = '23514';
    end if;
    if not exists (select 1 from public.eval_runs r join public.dataset_items i on i.dataset_id = r.dataset_id
                   where r.id = new.run_id and i.id = new.item_id) then
      raise exception 'item is not part of the run''s dataset' using errcode = '23514';
    end if;
    if not exists (select 1 from public.eval_runs r where r.id = new.run_id and new.model = any (r.candidates)) then
      raise exception 'model is not a candidate of the run' using errcode = '23514';
    end if;
  else -- eval_rubrics
    new.updated_at := now();
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------- the gate
-- status: none (no check was made), pending (running), error (the check could not score enough answers), failed (below the tolerance, or the own model did not
-- answer enough), passed, overridden. Scores are averages over the examples that were scored; every number is for the held-out examples only.
create function private.own_model_gate_calc(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r public.own_model_requests; run public.eval_runs; v_own text; own_rows bigint; own_scored bigint; own_avg numeric; src_rows bigint; src_scored bigint; src_avg numeric;
  v_diff numeric; v_status text; v_reason text;
begin
  select * into r from public.own_model_requests where id = p_request;
  if not found then return null; end if;
  v_own := r.name || '-v1';
  if r.eval_run_id is not null then
    select * into run from public.eval_runs where id = r.eval_run_id;
    select count(*), count(e.score), round(avg(e.score), 4) into own_rows, own_scored, own_avg from public.eval_results e where e.run_id = r.eval_run_id and e.model = v_own;
    select count(*), count(e.score), round(avg(e.score), 4) into src_rows, src_scored, src_avg from public.eval_results e where e.run_id = r.eval_run_id and e.model = r.source_model;
  end if;
  if own_scored > 0 and src_scored > 0 then v_diff := round(own_avg - src_avg, 4); end if;   -- the numbers are shown whatever the state is
  if r.gate_overridden_at is not null then v_status := 'overridden'; v_reason := 'released after a manual review';
  elsif r.eval_run_id is null or run.id is null then v_status := 'none'; v_reason := 'no quality check was made for this model (the dataset had no held-out examples)';
  elsif run.status in ('queued', 'running') then v_status := 'pending'; v_reason := 'the check is running';
  elsif run.status in ('failed', 'cancelled') then v_status := 'error'; v_reason := 'the check did not finish' || coalesce(' (' || left(run.error, 120) || ')', '');
  elsif coalesce(src_rows, 0) = 0 or coalesce(own_rows, 0) = 0 or src_scored < 0.5 * src_rows then
    v_status := 'error'; v_reason := 'the check could not score enough answers of ' || r.source_model || ' (the reference), for example because the credit ran out';
  elsif own_scored < 0.9 * own_rows then
    v_status := 'failed'; v_reason := 'the model answered or was scored for only ' || own_scored || ' of ' || own_rows || ' examples';
  else
    if v_diff >= r.gate_tolerance then v_status := 'passed'; v_reason := 'the model scored ' || own_avg || ' and ' || r.source_model || ' scored ' || src_avg || ', within the allowed difference of ' || (-r.gate_tolerance);
    else v_status := 'failed'; v_reason := 'the model scored ' || own_avg || ' but ' || r.source_model || ' scored ' || src_avg || ' (allowed difference ' || (-r.gate_tolerance) || ')';
    end if;
  end if;
  return jsonb_build_object('status', v_status, 'reason', v_reason, 'own_name', v_own, 'source_name', r.source_model, 'own_avg', own_avg, 'source_avg', src_avg, 'diff', v_diff,
    'tolerance', r.gate_tolerance, 'own_rows', coalesce(own_rows, 0), 'own_scored', coalesce(own_scored, 0), 'source_rows', coalesce(src_rows, 0), 'source_scored', coalesce(src_scored, 0),
    'run_id', r.eval_run_id, 'run_status', run.status, 'run_total', run.progress_total, 'run_done', run.progress_done, 'judge_model', r.judge_model);
end $$;
revoke all on function private.own_model_gate_calc(uuid) from public, anon, authenticated;

-- what a customer may see of the gate: the numbers and the state, never the operator's override reason
create function private.own_model_gate_for_member(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.own_model_requests where id = p_request;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin', 'developer', 'analyst']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return private.own_model_gate_calc(p_request);
end $$;
revoke all on function private.own_model_gate_for_member(uuid) from public, anon;
grant execute on function private.own_model_gate_for_member(uuid) to authenticated;
create function public.own_model_gate(p_request uuid) returns jsonb language sql stable security invoker set search_path = '' as $$ select private.own_model_gate_for_member(p_request) $$;
revoke all on function public.own_model_gate(uuid) from public, anon;
grant execute on function public.own_model_gate(uuid) to authenticated;

create or replace function private.own_model_move(p_request uuid, p_to text, p_kind text, p_note text) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_gate jsonb; v_ok boolean; v_from text; v_micro bigint; v_bal bigint; v_charged bigint; v_refunded bigint;
begin
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  v_from := r.status;
  if p_kind = 'customer' and p_to not in ('accepted', 'cancelled') then raise exception 'customers can only accept a quote or cancel' using errcode = '42501'; end if;
  if p_kind = 'operator' and p_to in ('accepted', 'cancelled') then raise exception 'only the customer can accept a quote or cancel' using errcode = '42501'; end if;
  v_ok := case r.status
    when 'requested' then p_to in ('quoted', 'rejected', 'cancelled')
    when 'quoted' then p_to in ('quoted', 'accepted', 'rejected', 'cancelled')
    when 'accepted' then p_to in ('training', 'rejected', 'cancelled')
    when 'training' then p_to in ('delivered', 'failed')
    when 'delivered' then p_to in ('live', 'failed')
    when 'live' then p_to = 'retired'
    else false end;
  if not v_ok then raise exception 'a request that is % cannot become %', r.status, p_to using errcode = 'P0001'; end if;
  if p_to = 'live' and r.model_id is null then raise exception 'deliver the model first: a request goes live only after it was delivered' using errcode = 'P0001'; end if;
  if p_to = 'live' then   -- the quality gate: it must have passed or have been overridden with a reason
    v_gate := private.own_model_gate_calc(r.id);
    if v_gate ->> 'status' not in ('passed', 'overridden') then
      raise exception '%', case v_gate ->> 'status'
        when 'pending' then 'the quality check has not finished yet. Go live after it passed, or override it with a reason.'
        else 'the quality check did not pass: ' || (v_gate ->> 'reason') || '. Override it with a reason to go live anyway.' end using errcode = 'P0001';
    end if;
  end if;
  v_charged := r.charged_micro; v_refunded := r.refunded_micro;
  if p_to = 'accepted' then
    v_micro := round(r.train_price_usd * 1000000)::bigint;
    if v_micro > 0 then
      insert into public.org_balances (org_id) values (r.org_id) on conflict do nothing;
      select b.balance_micro into v_bal from public.org_balances b where b.org_id = r.org_id for update;      -- the same lock billing_apply takes: no usage charge slips in between
      if v_bal < v_micro then
        raise exception 'you need $% of credit to accept this price and your balance is $%. Top up on the Billing page, then accept again', to_char(v_micro / 1000000.0, 'FM999999990.00'), to_char(v_bal / 1000000.0, 'FM999999990.00') using errcode = 'P0001';
      end if;
      perform private.billing_apply(r.org_id, 'training', -v_micro, 'train:' || r.id::text, left('own model ' || r.name, 200), jsonb_build_object('request_id', r.id, 'name', r.name), (select auth.uid()));
    end if;
    v_charged := v_micro;
  elsif p_to in ('rejected', 'failed', 'cancelled') and coalesce(r.charged_micro, 0) > 0 and r.refunded_micro is null then
    perform private.billing_apply(r.org_id, 'training_refund', r.charged_micro, 'train_refund:' || r.id::text, left('refund own model ' || r.name, 200), jsonb_build_object('request_id', r.id, 'name', r.name, 'reason', p_to), (select auth.uid()));
    v_refunded := r.charged_micro;
  end if;
  update public.own_model_requests set status = p_to, updated_at = now(), accepted_at = case when p_to = 'accepted' then now() else accepted_at end,
    charged_micro = v_charged, refunded_micro = v_refunded where id = r.id returning * into r;
  -- the customer's model is CALLABLE by customers only while the request is live (released). Delivered: enabled but unreleased, so only its org's eval key can reach
  -- it (the quality check runs before release). Retired, failed or anything else: switched off.
  if r.model_id is not null then
    update public.models set enabled = (p_to in ('delivered', 'live')), released = (p_to = 'live'), updated_at = now() where id = r.model_id;
  end if;
  insert into public.own_model_events (request_id, org_id, from_status, to_status, actor, actor_kind, note)
  values (r.id, r.org_id, v_from, p_to, (select auth.uid()), p_kind, nullif(btrim(p_note), ''));
  return r;
end $$;
revoke all on function private.own_model_move(uuid, text, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------- delivery now also starts the check
drop function public.platform_deliver_own_model(uuid, text, text, text);
drop function private.platform_deliver_own_model(uuid, text, text, text);

create function private.own_model_start_check(p_request uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_run uuid;
begin
  select * into r from public.own_model_requests where id = p_request;
  insert into public.eval_runs (org_id, project_id, dataset_id, name, candidates, judge_model, rubric_kind, rubric_text, compare_original, max_cost_usd, held_out_only)
  values (r.org_id, r.project_id, r.dataset_id, left('Quality check: ' || r.name || '-v1', 100), array[r.name || '-v1', r.source_model], r.judge_model, 'correctness',
          'Judge whether the answer is factually correct and actually answers what the user asked. If an expected answer is given, the answer should say the same thing (wording may differ). Penalize wrong facts, made-up details and answers that miss the question.',
          false, 2, true)
  returning id into v_run;
  update public.own_model_requests set eval_run_id = v_run where id = r.id;
  return v_run;
end $$;
revoke all on function private.own_model_start_check(uuid) from public, anon, authenticated;

create function private.platform_deliver_own_model(p_request uuid, p_provider text, p_adapter text, p_note text default null, p_judge text default null) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; b public.tunable_base_models; v_prov public.providers; v_adapter text := btrim(coalesce(p_adapter, '')); v_model uuid; v_name text; v_judge text;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status <> 'training' then raise exception 'a request that is % cannot be delivered (only one that is in training)', r.status using errcode = 'P0001'; end if;
  if r.model_id is not null then raise exception 'this request already has a model' using errcode = 'P0001'; end if;
  select * into v_prov from public.providers where id = p_provider;
  if not found or v_prov.adapter is distinct from 'selfhost' or not v_prov.enabled then
    raise exception 'choose a self-hosted server that is switched on' using errcode = '22023';
  end if;
  if v_adapter !~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$' then
    raise exception 'the name the server uses for this model has letters, digits and . _ : / @ + - only, no spaces' using errcode = '22023';
  end if;
  v_judge := coalesce(nullif(btrim(p_judge), ''), r.source_model);
  if not exists (select 1 from public.models m where m.public_name = v_judge and m.owner_org_id is null and m.enabled and coalesce((m.capabilities ->> 'chat')::boolean, false)) then
    raise exception 'the judge must be a public chat model that is switched on' using errcode = '22023';
  end if;
  v_name := r.name || '-v1';
  if exists (select 1 from public.models m where m.public_name = v_name and m.owner_org_id is null) then
    raise exception 'a public model is already called %', v_name using errcode = '22023';
  end if;
  select * into b from public.tunable_base_models where id = r.base_model_id;
  begin
    insert into public.models (public_name, owner_org_id, display_name, family, capabilities, kind, context_length, enabled, released, fallback_model)
    values (v_name, r.org_id, v_name, coalesce(b.family, r.base_model_label), '{"chat": true, "streaming": true}', 'chat', coalesce(b.context_length, 8192), true, false, r.source_model)
    returning id into v_model;
  exception when unique_violation then
    raise exception 'this organization already has a model called %', v_name using errcode = '22023';
  end;
  insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, region, trains_on_data, enabled, verified_at, deployed_at)
  values (v_model, p_provider, v_adapter, 1, r.input_price_per_1m, r.output_price_per_1m, 'global', false, true, now(), now());
  update public.own_model_requests set model_id = v_model, adapter_name = v_adapter, judge_model = v_judge where id = r.id;
  -- the quality check needs held-out examples; a dataset without any is delivered with no check (going live then needs an override with a reason)
  if r.dataset_id is not null and exists (select 1 from public.dataset_items i where i.dataset_id = r.dataset_id and i.included and i.held_out) then
    perform private.own_model_start_check(r.id);
  end if;
  return private.own_model_move(r.id, 'delivered', 'operator', p_note);
end $$;

create function private.platform_override_own_model_gate(p_request uuid, p_reason text) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_reason text := btrim(coalesce(p_reason, '')); v_before jsonb;
begin
  perform private.platform_guard();
  if length(v_reason) < 10 or length(v_reason) > 1000 then raise exception 'write the reason in at least 10 characters (it is kept in the audit log)' using errcode = '22023'; end if;
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status <> 'delivered' then raise exception 'only a delivered model can be released this way (this request is %)', r.status using errcode = 'P0001'; end if;
  v_before := private.own_model_gate_calc(r.id);   -- the gate as it was when the operator decided
  update public.own_model_requests set gate_override_reason = v_reason, gate_overridden_by = (select auth.uid()), gate_overridden_at = now(), updated_at = now() where id = r.id returning * into r;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (r.org_id, (select auth.uid()), 'own_model.gate_overridden', 'own_model_requests', r.id::text,
          jsonb_build_object('reason', v_reason, 'model', r.name || '-v1', 'gate_before', v_before));
  return r;
end $$;

create function private.platform_rerun_own_model_gate(p_request uuid) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_run public.eval_runs;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status <> 'delivered' then raise exception 'the check can only be run again while the model is delivered (this request is %)', r.status using errcode = 'P0001'; end if;
  select * into v_run from public.eval_runs where id = r.eval_run_id;
  if found and v_run.status in ('queued', 'running') then raise exception 'the check is still running' using errcode = 'P0001'; end if;
  perform private.own_model_start_check(r.id);
  update public.own_model_requests set gate_override_reason = null, gate_overridden_by = null, gate_overridden_at = null, updated_at = now() where id = r.id returning * into r;   -- a new check replaces an old override
  return r;
end $$;

create function private.platform_set_own_model_tolerance(p_request uuid, p_tolerance numeric) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests;
begin
  perform private.platform_guard();
  if p_tolerance is null or p_tolerance > 0 or p_tolerance < -1 then raise exception 'the allowed difference is a number from 0 to 1 (0.05 lets the model score 0.05 below the model it replaces)' using errcode = '22023'; end if;
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status not in ('training', 'delivered') then raise exception 'the allowed difference can only change before the model goes live (this request is %)', r.status using errcode = 'P0001'; end if;
  update public.own_model_requests set gate_tolerance = p_tolerance, updated_at = now() where id = r.id returning * into r;
  return r;
end $$;

revoke all on function private.platform_deliver_own_model(uuid, text, text, text, text), private.platform_override_own_model_gate(uuid, text),
  private.platform_rerun_own_model_gate(uuid), private.platform_set_own_model_tolerance(uuid, numeric) from public, anon;
grant execute on function private.platform_deliver_own_model(uuid, text, text, text, text), private.platform_override_own_model_gate(uuid, text),
  private.platform_rerun_own_model_gate(uuid), private.platform_set_own_model_tolerance(uuid, numeric) to authenticated;
create function public.platform_deliver_own_model(p_request uuid, p_provider text, p_adapter text, p_note text default null, p_judge text default null) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_deliver_own_model(p_request, p_provider, p_adapter, p_note, p_judge) $$;
create function public.platform_override_own_model_gate(p_request uuid, p_reason text) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_override_own_model_gate(p_request, p_reason) $$;
create function public.platform_rerun_own_model_gate(p_request uuid) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_rerun_own_model_gate(p_request) $$;
create function public.platform_set_own_model_tolerance(p_request uuid, p_tolerance numeric) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_set_own_model_tolerance(p_request, p_tolerance) $$;
revoke all on function public.platform_deliver_own_model(uuid, text, text, text, text), public.platform_override_own_model_gate(uuid, text),
  public.platform_rerun_own_model_gate(uuid), public.platform_set_own_model_tolerance(uuid, numeric) from public, anon;
grant execute on function public.platform_deliver_own_model(uuid, text, text, text, text), public.platform_override_own_model_gate(uuid, text),
  public.platform_rerun_own_model_gate(uuid), public.platform_set_own_model_tolerance(uuid, numeric) to authenticated;

-- the Models page: unreleased models are not listed
create or replace function catalog_api.model_catalog(p_org uuid)
returns table (
  public_name text, display_name text, vendor text, family text, description text, released_at date, status text,
  capabilities jsonb, context_length int, max_output_tokens int, owned_by_org boolean,
  provider text, priority int, input_price numeric, output_price numeric, cached_input_price numeric, region text, trains_on_data boolean,
  markup_pct numeric,
  lifecycle text, version text, input_modalities text[], output_modalities text[], max_input_tokens int, training_cutoff date, price_verified boolean,
  route_id uuid, provider_name text, provider_badge text,
  kind text, retires_at date, price_unit text, unit_price numeric, deployed boolean
)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_member boolean := p_org is not null and private.has_role(p_org, array['owner','admin','developer','analyst','billing']);
  v_markup numeric;
begin
  select coalesce(case when v_member then ob.markup_pct end, s.default_markup_pct) into v_markup
    from public.billing_settings s left join public.org_billing ob on ob.org_id = p_org where s.id = 1;
  return query
    select m.public_name, m.display_name, m.vendor, m.family, m.description, m.released_at, m.status,
           m.capabilities, m.context_length, m.max_output_tokens, m.owner_org_id is not null,
           r.provider, r.priority,
           round(r.input_price * (1 + case when pr.adapter = 'selfhost' then 0 else v_markup end / 100), 6), round(r.output_price * (1 + case when pr.adapter = 'selfhost' then 0 else v_markup end / 100), 6),
           round(r.cached_input_price * (1 + case when pr.adapter = 'selfhost' then 0 else v_markup end / 100), 6), r.region, r.trains_on_data,
           v_markup,
           m.lifecycle, m.version, m.input_modalities, m.output_modalities, m.max_input_tokens, m.training_cutoff, r.verified_at is not null,
           r.id, pr.display_name, pr.badge,
           m.kind, m.retires_at, r.price_unit, round(r.unit_price * (1 + case when pr.adapter = 'selfhost' then 0 else v_markup end / 100), 6), r.deployed_at is not null
      from public.models m
      join public.model_routes r on r.model_id = m.id and r.enabled
      join public.providers pr on pr.id = r.provider and pr.enabled
     where m.enabled and m.released and (m.owner_org_id is null or (v_member and m.owner_org_id = p_org))
     order by m.vendor nulls last, m.public_name, r.priority;
end $$;
revoke all on function catalog_api.model_catalog(uuid) from public;
grant execute on function catalog_api.model_catalog(uuid) to anon, authenticated, service_role;

-- the operator's request page also gets the gate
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
    'dataset_available', r.dataset_id is not null,
    'report', v_report,
    'preview', jsonb_build_object('train', coalesce(v_train, '[]'), 'held_out', coalesce(v_held, '[]')),
    'can_export', r.dataset_id is not null and r.status in ('quoted', 'accepted', 'training'),
    'exports', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.created_at, 'actor_email', u.email, 'part', x.part, 'row_count', x.row_count) order by x.id desc), '[]')
                  from (select * from public.own_model_exports where request_id = r.id order by id desc limit 30) x left join auth.users u on u.id = x.actor));
end $$;
