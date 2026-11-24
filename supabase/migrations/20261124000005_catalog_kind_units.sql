-- Module C3a (plan: docs/plans/2026-11-22-azure-only.md): what kind of model it is, when it retires, how a route is priced and whether it is deployed.
--   * models.kind: chat | audio | embeddings | image | stt | tts | realtime | rerank | ocr | video. The gateway only serves chat and embeddings today; any other kind
--     gets a clear 400 model_not_supported. Existing models are chat, except the embedding model.
--   * models.retires_at: the retirement date Azure publishes (null = none known).
--   * model_routes.price_unit (token | image | second | 1k_chars | hour) and unit_price: token routes keep input_price/output_price per 1M tokens (unit_price
--     stays null); any other unit has its price in unit_price (null = not known yet, price not verified) and input/output price 0.
--   * model_routes.deployed_at: when the deployment exists on our Azure resource; null = not deployed yet. Routes that serve today count as deployed now.
--     The gateway keeps serving only ENABLED routes: a route imported from the Foundry list stays disabled until an operator has deployed it (C3b).
--   * model_catalog (public) and the operator's platform_list_catalog return the new fields.
-- The catalog_changes triggers record the backfill (who: the migration, no user).

alter table public.models add column kind text not null default 'chat'
  check (kind in ('chat', 'audio', 'embeddings', 'image', 'stt', 'tts', 'realtime', 'rerank', 'ocr', 'video'));
update public.models set kind = 'embeddings' where capabilities ->> 'embeddings' = 'true' and capabilities ->> 'chat' is distinct from 'true';
alter table public.models add column retires_at date;

alter table public.model_routes add column price_unit text not null default 'token' check (price_unit in ('token', 'image', 'second', '1k_chars', 'hour'));
alter table public.model_routes add column unit_price numeric(12, 6) check (unit_price >= 0);
alter table public.model_routes add constraint model_routes_unit_price_only_for_units check (price_unit <> 'token' or unit_price is null);
alter table public.model_routes add column deployed_at timestamptz;
update public.model_routes set deployed_at = now() where deployed_at is null;

-- ---------------------------------------------------------------- public catalog
drop function public.model_catalog(uuid);
drop function catalog_api.model_catalog(uuid);

create function catalog_api.model_catalog(p_org uuid)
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
           round(r.input_price * (1 + v_markup / 100), 6), round(r.output_price * (1 + v_markup / 100), 6),
           round(r.cached_input_price * (1 + v_markup / 100), 6), r.region, r.trains_on_data,
           v_markup,
           m.lifecycle, m.version, m.input_modalities, m.output_modalities, m.max_input_tokens, m.training_cutoff, r.verified_at is not null,
           r.id, pr.display_name, pr.badge,
           m.kind, m.retires_at, r.price_unit, round(r.unit_price * (1 + v_markup / 100), 6), r.deployed_at is not null
      from public.models m
      join public.model_routes r on r.model_id = m.id and r.enabled
      join public.providers pr on pr.id = r.provider and pr.enabled
     where m.enabled and (m.owner_org_id is null or (v_member and m.owner_org_id = p_org))
     order by m.vendor nulls last, m.public_name, r.priority;
end $$;
revoke all on function catalog_api.model_catalog(uuid) from public;
grant execute on function catalog_api.model_catalog(uuid) to anon, authenticated, service_role;

create function public.model_catalog(p_org uuid default null)
returns table (
  public_name text, display_name text, vendor text, family text, description text, released_at date, status text,
  capabilities jsonb, context_length int, max_output_tokens int, owned_by_org boolean,
  provider text, priority int, input_price numeric, output_price numeric, cached_input_price numeric, region text, trains_on_data boolean,
  markup_pct numeric,
  lifecycle text, version text, input_modalities text[], output_modalities text[], max_input_tokens int, training_cutoff date, price_verified boolean,
  route_id uuid, provider_name text, provider_badge text,
  kind text, retires_at date, price_unit text, unit_price numeric, deployed boolean
)
language sql stable security invoker set search_path = '' as $$ select * from catalog_api.model_catalog(p_org) $$;
revoke all on function public.model_catalog(uuid) from public;
grant execute on function public.model_catalog(uuid) to anon, authenticated, service_role;

-- ---------------------------------------------------------------- operator's catalog list: the new fields
create or replace function private.platform_list_catalog() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  return jsonb_build_object(
    'providers', (select coalesce(jsonb_agg(to_jsonb(p) order by p.sort, p.id), '[]') from public.providers p),
    'models', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'public_name', m.public_name, 'display_name', m.display_name, 'vendor', m.vendor, 'family', m.family,
                'description', m.description, 'released_at', m.released_at, 'status', m.status, 'lifecycle', m.lifecycle, 'version', m.version, 'capabilities', m.capabilities,
                'context_length', m.context_length, 'max_output_tokens', m.max_output_tokens, 'max_input_tokens', m.max_input_tokens, 'input_modalities', m.input_modalities,
                'output_modalities', m.output_modalities, 'training_cutoff', m.training_cutoff, 'enabled', m.enabled, 'kind', m.kind, 'retires_at', m.retires_at)
                order by m.vendor nulls last, m.public_name), '[]')
               from public.models m where m.owner_org_id is null),
    'routes', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'model', m.public_name, 'provider', r.provider, 'provider_model_id', r.provider_model_id, 'priority', r.priority,
                'input_price', r.input_price, 'output_price', r.output_price, 'cached_input_price', r.cached_input_price, 'region', r.region, 'trains_on_data', r.trains_on_data,
                'enabled', r.enabled, 'verified_at', r.verified_at, 'price_unit', r.price_unit, 'unit_price', r.unit_price, 'deployed_at', r.deployed_at)
                order by m.public_name, r.priority), '[]')
               from public.model_routes r join public.models m on m.id = r.model_id where m.owner_org_id is null),
    'aliases', (select coalesce(jsonb_agg(jsonb_build_object('alias', a.alias, 'model', m.public_name, 'enabled', a.enabled) order by a.alias), '[]')
               from public.model_aliases a join public.models m on m.id = a.model_id where m.owner_org_id is null));
end $$;
