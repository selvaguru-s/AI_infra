-- Platform model catalog (idempotent; run with scripts/seed-catalog.sh).
-- !! PRICES, CONTEXT LENGTHS AND OPENROUTER IDS BELOW ARE PLACEHOLDERS (verified_at is NULL).
-- !! Check each against the provider's pricing page, then set verified_at, before billing anyone.
-- Azure only (module Z5a). For the models LISTED here, routes not listed here are deleted, so this file is the source of truth for them.
-- Models and routes made by migrations (the other Azure models) are never touched. Run this BEFORE the migrations that add them
-- anyway, as the rebuild recipe says; a previous version deleted every route it did not list (the 2026-11-20 incident).
\set ON_ERROR_STOP on
begin;
create temp table seeded_routes (id uuid);
create temp table seeded_models (name text);

create function pg_temp.model(p_name text, p_display text, p_family text, p_caps jsonb, p_ctx int, p_maxout int, p_aliases text[] default '{}')
returns void language plpgsql as $$
declare v_id uuid;
begin
  insert into public.models (public_name, display_name, family, capabilities, context_length, max_output_tokens)
  values (p_name, p_display, p_family, p_caps, p_ctx, p_maxout)
  on conflict (public_name) where owner_org_id is null
  do update set display_name = excluded.display_name, family = excluded.family, capabilities = excluded.capabilities,
     context_length = excluded.context_length, max_output_tokens = excluded.max_output_tokens, enabled = true, updated_at = now()
  returning id into v_id;
  insert into seeded_models values (p_name);
  delete from public.model_aliases where model_id = v_id and alias <> all (p_aliases);
  insert into public.model_aliases (alias, model_id) select a, v_id from unnest(p_aliases) a
  on conflict (alias) do update set model_id = excluded.model_id;
end $$;

create function pg_temp.route(p_model text, p_prio int, p_provider text, p_pmid text, p_in numeric, p_out numeric,
                              p_cached numeric default null, p_trains boolean default false)
returns void language plpgsql as $$
declare v_model uuid; v_id uuid;
begin
  select id into v_model from public.models where public_name = p_model and owner_org_id is null;
  -- free the (model, priority) slot if it is held by a different provider route
  delete from public.model_routes where model_id = v_model and priority = p_prio
     and (provider, provider_model_id) <> (p_provider, p_pmid);
  insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, cached_input_price, trains_on_data)
  values (v_model, p_provider, p_pmid, p_prio, p_in, p_out, p_cached, p_trains)
  on conflict (model_id, provider, provider_model_id)
  do update set priority = excluded.priority, input_price = excluded.input_price, output_price = excluded.output_price,
     cached_input_price = excluded.cached_input_price, trains_on_data = excluded.trains_on_data, enabled = true
  returning id into v_id;
  insert into seeded_routes values (v_id);
end $$;

-- capabilities shorthands
-- chat models: {"chat":true,"tools":..,"vision":..,"json":true,"streaming":true}
select pg_temp.model('gpt-5', 'GPT-5', 'gpt', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 400000, 128000);
select pg_temp.model('gpt-5-mini', 'GPT-5 mini', 'gpt', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 400000, 128000);
select pg_temp.model('gpt-5-nano', 'GPT-5 nano', 'gpt', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 400000, 128000);
select pg_temp.model('text-embedding-3-small', 'Text Embedding 3 Small', 'embedding', '{"embeddings":true}', 8191, null);

-- route(model, priority, provider, provider model id, $in/1M, $out/1M, $cached-in/1M, trains_on_data)
-- Azure OpenAI (provider_model_id = the DEPLOYMENT name; convention: deployment named like the model)
select pg_temp.route('gpt-5', 1, 'azure-openai', 'gpt-5', 1.25, 10, 0.125);
select pg_temp.route('gpt-5-mini', 1, 'azure-openai', 'gpt-5-mini', 0.25, 2, 0.025);
select pg_temp.route('gpt-5-nano', 1, 'azure-openai', 'gpt-5-nano', 0.05, 0.4, 0.005);
select pg_temp.route('text-embedding-3-small', 1, 'azure-openai', 'text-embedding-3-small', 0.02, 0);

delete from public.model_routes r using public.models m
 where r.model_id = m.id and m.owner_org_id is null and m.public_name in (select name from seeded_models)
   and r.id not in (select id from seeded_routes);
commit;
