-- Platform model catalog (idempotent; run with scripts/seed-catalog.sh).
-- !! PRICES, CONTEXT LENGTHS AND OPENROUTER IDS BELOW ARE PLACEHOLDERS (verified_at is NULL).
-- !! Check each against the provider's pricing page, then set verified_at, before billing anyone.
-- Routes not listed here are deleted for public models, so this file is the source of truth.
\set ON_ERROR_STOP on
begin;
create temp table seeded_routes (id uuid);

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
select pg_temp.model('claude-opus-5-5', 'Claude Opus 5.5', 'claude', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 200000, 32000, array['claude-opus-5.5']);
select pg_temp.model('claude-sonnet-5-5', 'Claude Sonnet 5.5', 'claude', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 200000, 64000, array['claude-sonnet-5.5']);
select pg_temp.model('claude-haiku-5-5', 'Claude Haiku 5.5', 'claude', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true}', 200000, 64000, array['claude-haiku-5.5']);
select pg_temp.model('gemini-2.5-pro', 'Gemini 2.5 Pro', 'gemini', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 1048576, 65536);
select pg_temp.model('gemini-2.5-flash', 'Gemini 2.5 Flash', 'gemini', '{"chat":true,"tools":true,"vision":true,"json":true,"streaming":true,"reasoning":true}', 1048576, 65536);
select pg_temp.model('deepseek-chat', 'DeepSeek Chat', 'deepseek', '{"chat":true,"tools":true,"vision":false,"json":true,"streaming":true}', 128000, 8192);
select pg_temp.model('deepseek-reasoner', 'DeepSeek Reasoner', 'deepseek', '{"chat":true,"tools":true,"vision":false,"json":true,"streaming":true,"reasoning":true}', 128000, 64000);

-- route(model, priority, provider, provider model id, $in/1M, $out/1M, $cached-in/1M, trains_on_data)
select pg_temp.route('gpt-5', 1, 'openai', 'gpt-5', 1.25, 10, 0.125);
select pg_temp.route('gpt-5-mini', 1, 'openai', 'gpt-5-mini', 0.25, 2, 0.025);
-- Azure OpenAI as second route (provider_model_id = the DEPLOYMENT name; convention: deployment named like the model)
select pg_temp.route('gpt-5', 2, 'azure-openai', 'gpt-5', 1.25, 10, 0.125);
select pg_temp.route('gpt-5-mini', 2, 'azure-openai', 'gpt-5-mini', 0.25, 2, 0.025);
select pg_temp.route('gpt-5-nano', 1, 'openai', 'gpt-5-nano', 0.05, 0.4, 0.005);
select pg_temp.route('gpt-5-nano', 2, 'azure-openai', 'gpt-5-nano', 0.05, 0.4, 0.005);
select pg_temp.route('text-embedding-3-small', 1, 'openai', 'text-embedding-3-small', 0.02, 0);
select pg_temp.route('text-embedding-3-small', 2, 'azure-openai', 'text-embedding-3-small', 0.02, 0);
select pg_temp.route('claude-opus-5-5', 1, 'anthropic', 'claude-opus-5-5', 5, 25, 0.5);
select pg_temp.route('claude-sonnet-5-5', 1, 'anthropic', 'claude-sonnet-5-5', 3, 15, 0.3);
select pg_temp.route('claude-haiku-5-5', 1, 'anthropic', 'claude-haiku-5-5', 1, 5, 0.1);
select pg_temp.route('gemini-2.5-pro', 1, 'google', 'gemini-2.5-pro', 1.25, 10, 0.31);
select pg_temp.route('gemini-2.5-flash', 1, 'google', 'gemini-2.5-flash', 0.3, 2.5, 0.075);
select pg_temp.route('deepseek-chat', 1, 'deepseek', 'deepseek-chat', 0.28, 0.42, 0.028, true);
select pg_temp.route('deepseek-reasoner', 1, 'deepseek', 'deepseek-reasoner', 0.28, 0.42, 0.028, true);

delete from public.model_routes r using public.models m
 where r.model_id = m.id and m.owner_org_id is null and r.id not in (select id from seeded_routes);
commit;
