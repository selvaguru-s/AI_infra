-- Module F12 (Phase 5): deliver the trained model and serve it.
--   * models.fallback_model: for a customer's own model, the public model that answers when every route of it fails (the gateway tries it after the
--     own model's routes; it is billed at that model's normal price).
--   * own_model_requests.model_id / adapter_name: the private model made on delivery and the name the vLLM server serves it under.
--   * platform_deliver_own_model (operator): from 'training' it creates the private model <name>-v1 (owner = the customer's org, chat, family = the base
--     model, fallback = the model it replaces), its ONE route on a self-hosted provider at the QUOTED prices (verified, deployed now) and moves the request
--     to 'delivered', all in one transaction. The model is created SWITCHED OFF: private.own_model_move switches it on when the request goes live and off
--     again when it is retired or fails, so a customer is never served a model that has not been released.
--   * The generic move to 'delivered' is closed (use the deliver function) and 'live' needs a delivered model.

alter table public.models
  add column fallback_model text check (fallback_model is null or fallback_model ~ '^[a-z0-9][a-z0-9._/-]{0,99}$'),
  add constraint models_fallback_only_private check (fallback_model is null or owner_org_id is not null);
alter table public.own_model_requests
  add column model_id uuid references public.models (id) on delete set null,
  add column adapter_name text check (adapter_name is null or adapter_name ~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$');

create or replace function private.own_model_move(p_request uuid, p_to text, p_kind text, p_note text) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_ok boolean; v_from text; v_micro bigint; v_bal bigint; v_charged bigint; v_refunded bigint;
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
  -- the customer's model is served only while the request is live: delivering creates it switched off, going live switches it on, anything else switches it off
  if r.model_id is not null then
    update public.models set enabled = (p_to = 'live'), updated_at = now() where id = r.model_id and enabled is distinct from (p_to = 'live');
  end if;
  insert into public.own_model_events (request_id, org_id, from_status, to_status, actor, actor_kind, note)
  values (r.id, r.org_id, v_from, p_to, (select auth.uid()), p_kind, nullif(btrim(p_note), ''));
  return r;
end $$;
revoke all on function private.own_model_move(uuid, text, text, text) from public, anon, authenticated;

-- the operator's generic move no longer delivers: the deliver function does (it makes the model and its route)
create or replace function private.platform_own_model_move(p_request uuid, p_to text, p_note text default null) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  if p_to = 'quoted' then raise exception 'use platform_own_model_quote to quote a request' using errcode = '22023'; end if;
  if p_to = 'delivered' then raise exception 'use platform_deliver_own_model to deliver a request: it creates the model and its route' using errcode = '22023'; end if;
  return private.own_model_move(p_request, p_to, 'operator', p_note);
end $$;

create function private.platform_deliver_own_model(p_request uuid, p_provider text, p_adapter text, p_note text default null) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; b public.tunable_base_models; v_prov public.providers; v_adapter text := btrim(coalesce(p_adapter, '')); v_model uuid; v_name text;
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
  v_name := r.name || '-v1';
  if exists (select 1 from public.models m where m.public_name = v_name and m.owner_org_id is null) then
    raise exception 'a public model is already called %', v_name using errcode = '22023';
  end if;
  select * into b from public.tunable_base_models where id = r.base_model_id;
  begin
    insert into public.models (public_name, owner_org_id, display_name, family, capabilities, kind, context_length, enabled, fallback_model)
    values (v_name, r.org_id, v_name, coalesce(b.family, r.base_model_label), '{"chat": true, "streaming": true}', 'chat', coalesce(b.context_length, 8192), false, r.source_model)
    returning id into v_model;
  exception when unique_violation then
    raise exception 'this organization already has a model called %', v_name using errcode = '22023';
  end;
  insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, region, trains_on_data, enabled, verified_at, deployed_at)
  values (v_model, p_provider, v_adapter, 1, r.input_price_per_1m, r.output_price_per_1m, 'global', false, true, now(), now());
  update public.own_model_requests set model_id = v_model, adapter_name = v_adapter where id = r.id;
  return private.own_model_move(r.id, 'delivered', 'operator', p_note);
end $$;

revoke all on function private.platform_own_model_move(uuid, text, text), private.platform_deliver_own_model(uuid, text, text, text) from public, anon;
grant execute on function private.platform_own_model_move(uuid, text, text), private.platform_deliver_own_model(uuid, text, text, text) to authenticated;
create function public.platform_deliver_own_model(p_request uuid, p_provider text, p_adapter text, p_note text default null) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_deliver_own_model(p_request, p_provider, p_adapter, p_note) $$;
revoke all on function public.platform_deliver_own_model(uuid, text, text, text) from public, anon;
grant execute on function public.platform_deliver_own_model(uuid, text, text, text) to authenticated;

-- the operator's request page also lists the self-hosted servers to choose from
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
    'dataset_available', r.dataset_id is not null,
    'report', v_report,
    'preview', jsonb_build_object('train', coalesce(v_train, '[]'), 'held_out', coalesce(v_held, '[]')),
    'can_export', r.dataset_id is not null and r.status in ('quoted', 'accepted', 'training'),
    'exports', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.created_at, 'actor_email', u.email, 'part', x.part, 'row_count', x.row_count) order by x.id desc), '[]')
                  from (select * from public.own_model_exports where request_id = r.id order by id desc limit 30) x left join auth.users u on u.id = x.actor));
end $$;

-- An own model's route price is the price on the customer's quote and is FINAL (no markup, decision 2026-11-27): the Models page must show what the gateway bills.
-- Routes of self-hosted providers therefore skip the org markup; everything else is as before.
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
     where m.enabled and (m.owner_org_id is null or (v_member and m.owner_org_id = p_org))
     order by m.vendor nulls last, m.public_name, r.priority;
end $$;
revoke all on function catalog_api.model_catalog(uuid) from public;
grant execute on function catalog_api.model_catalog(uuid) to anon, authenticated, service_role;
