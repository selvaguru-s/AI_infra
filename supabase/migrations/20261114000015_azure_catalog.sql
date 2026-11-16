-- Azure as the main provider (2026-11-16): Azure-style model details, Azure first for the GPT family, the chat models Azure AI Foundry
-- sells (from the catalog at ai.azure.com/catalog/models), price verification, and a platform-admin price editor.
--
-- Conventions:
--   * an azure-openai route's provider_model_id is the Azure DEPLOYMENT name; deployments are named exactly like the model in Azure.
--   * verified_at on a route = the price was checked against an official list price. NULL = placeholder, shown as "Price not verified".

-- ---------------------------------------------------------------- model details
alter table public.models
  add column lifecycle text not null default 'ga' check (lifecycle in ('ga', 'preview')),
  add column version text,
  add column input_modalities text[] not null default '{text}',
  add column output_modalities text[] not null default '{text}',
  add column max_input_tokens int check (max_input_tokens > 0),
  add column training_cutoff date;

alter table public.model_routes add column price_updated_by uuid references auth.users(id) on delete set null;

-- existing models: facts from Microsoft's "Foundry Models sold by Azure" docs and the providers' public model pages
update public.models set version = '2025-08-07', max_input_tokens = 272000, training_cutoff = date '2024-09-30', input_modalities = '{text,image}'
  where owner_org_id is null and public_name = 'gpt-5';
update public.models set version = '2025-08-07', max_input_tokens = 272000, training_cutoff = date '2024-05-31', input_modalities = '{text,image}'
  where owner_org_id is null and public_name in ('gpt-5-mini', 'gpt-5-nano');
update public.models set training_cutoff = date '2021-09-01', output_modalities = '{embedding}'
  where owner_org_id is null and public_name = 'text-embedding-3-small';
update public.models set input_modalities = '{text,image}'
  where owner_org_id is null and public_name in ('claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gemini-2.5-pro', 'gemini-2.5-flash');

-- Azure first for the OpenAI models Azure sells (OpenAI direct becomes the fallback). The (model_id, priority) pair is unique, so
-- move OpenAI out of the way first.
update public.model_routes r set priority = 99 from public.models m
  where m.id = r.model_id and m.owner_org_id is null and r.provider = 'openai' and m.public_name in ('gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'text-embedding-3-small');
update public.model_routes r set priority = 1 from public.models m
  where m.id = r.model_id and m.owner_org_id is null and r.provider = 'azure-openai' and m.public_name in ('gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'text-embedding-3-small');
update public.model_routes r set priority = 2 from public.models m
  where m.id = r.model_id and m.owner_org_id is null and r.provider = 'openai' and r.priority = 99;

-- prices that match the providers' public list prices are marked verified; Claude 5.5 prices stay unverified
update public.model_routes r set verified_at = now() from public.models m
  where m.id = r.model_id and m.owner_org_id is null
    and m.public_name in ('gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'text-embedding-3-small', 'gemini-2.5-pro', 'gemini-2.5-flash', 'deepseek-chat', 'deepseek-reasoner');

-- ---------------------------------------------------------------- new Azure models (chat models sold through Azure AI Foundry)
create temporary table azure_seed (
  public_name text, deployment text, display_name text, vendor text, family text, description text, lifecycle text,
  context_length int, max_output int, max_input int, inputs text[], outputs text[], caps jsonb, version text, cutoff date,
  input_price numeric, output_price numeric, cached_price numeric, verified boolean
);

insert into azure_seed values
 -- OpenAI on Azure
 ('gpt-6.1-sol', 'gpt-6.1-sol', 'GPT-6.1 Sol', 'OpenAI', 'gpt', 'OpenAI''s GPT-6.1 Sol, served by Azure: a large-context frontier model for complex reasoning, coding and long documents.', 'ga', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-6.1-terra', 'gpt-6.1-terra', 'GPT-6.1 Terra', 'OpenAI', 'gpt', 'GPT-6.1 Terra, served by Azure: a GPT-6.1 variant that can also produce images.', 'preview', 1050000, 128000, null, '{text,image}', '{text,image}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-6-sol', 'gpt-6-sol', 'GPT-6 Sol', 'OpenAI', 'gpt', 'GPT-6 Sol, served by Azure.', 'preview', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-6-luna', 'gpt-6-luna', 'GPT-6 Luna', 'OpenAI', 'gpt', 'GPT-6 Luna, served by Azure.', 'preview', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-6-astra', 'gpt-6-astra', 'GPT-6 Astra', 'OpenAI', 'gpt', 'GPT-6 Astra, served by Azure.', 'preview', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-5.6-sol', 'gpt-5.6-sol', 'GPT-5.6 Sol', 'OpenAI', 'gpt', 'GPT-5.6 Sol, served by Azure.', 'preview', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-5.6-luna', 'gpt-5.6-luna', 'GPT-5.6 Luna', 'OpenAI', 'gpt', 'GPT-5.6 Luna, served by Azure.', 'preview', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-5.6-terra', 'gpt-5.6-terra', 'GPT-5.6 Terra', 'OpenAI', 'gpt', 'GPT-5.6 Terra, served by Azure.', 'preview', 1050000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-chat-latest', 'gpt-chat-latest', 'GPT Chat (latest)', 'OpenAI', 'gpt', 'The latest ChatGPT chat model, served by Azure. It follows OpenAI''s newest chat release, so behaviour can change over time.', 'preview', 200000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"json":true}', null, null, 1.00, 4.00, null, false),
 ('gpt-4.1', 'gpt-4.1', 'GPT-4.1', 'OpenAI', 'gpt', 'OpenAI''s GPT-4.1, served by Azure: a 1M-token context model that is strong at coding and following instructions.', 'ga', 1047576, 32768, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true}', '2025-04-14', date '2024-06-01', 2.00, 8.00, 0.50, true),
 ('gpt-4.1-mini', 'gpt-4.1-mini', 'GPT-4.1 mini', 'OpenAI', 'gpt', 'A faster, cheaper GPT-4.1 with the same 1M-token context, served by Azure.', 'ga', 1047576, 32768, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true}', '2025-04-14', date '2024-06-01', 0.40, 1.60, 0.10, true),
 ('o3', 'o3', 'o3', 'OpenAI', 'o-series', 'OpenAI''s o3 reasoning model, served by Azure: thinks step by step for maths, science and hard coding problems.', 'ga', 200000, 100000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', '2025-04-16', date '2024-06-01', 2.00, 8.00, 0.50, true),
 ('o4-mini', 'o4-mini', 'o4-mini', 'OpenAI', 'o-series', 'A fast, low-cost OpenAI reasoning model, served by Azure.', 'ga', 200000, 100000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true,"json":true,"reasoning":true}', '2025-04-16', date '2024-06-01', 1.10, 4.40, 0.275, true),
 -- xAI
 ('grok-4.7', 'grok-4.7', 'Grok 4.7', 'xAI', 'grok', 'xAI''s Grok 4.7, served by Azure, with a 500K-token context and very long answers.', 'ga', 500000, 500000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true}', null, null, 1.00, 4.00, null, false),
 ('grok-4.6', 'grok-4.6', 'Grok 4.6', 'xAI', 'grok', 'xAI''s Grok 4.6, served by Azure.', 'preview', 200000, 128000, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true}', null, null, 1.00, 4.00, null, false),
 ('grok-4.3', 'grok-4.3', 'Grok 4.3', 'xAI', 'grok', 'xAI''s Grok 4.3, served by Azure.', 'preview', 200000, 8192, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 -- Moonshot (Kimi)
 ('kimi-k3.1-pro', 'Kimi-K3.1-Pro', 'Kimi K3.1 Pro', 'Moonshot AI', 'kimi', 'Moonshot''s Kimi K3.1 Pro, served by Azure, with a 1M-token context and long outputs.', 'ga', 1048576, 262144, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true}', null, null, 1.00, 4.00, null, false),
 ('kimi-k2.7-code', 'Kimi-K2.7-Code', 'Kimi K2.7 Code', 'Moonshot AI', 'kimi', 'A Kimi model tuned for writing and fixing code, served by Azure.', 'preview', 262144, 262144, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true}', null, null, 1.00, 4.00, null, false),
 ('fw-kimi-k3', 'FW-Kimi-K3', 'Kimi K3 (Fireworks)', 'Moonshot AI', 'kimi', 'Kimi K3 hosted by Fireworks on Azure AI Foundry.', 'ga', 1048576, null, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 -- DeepSeek
 ('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash-1017', 'DeepSeek V4.1 Flash', 'DeepSeek', 'deepseek', 'DeepSeek''s fast V4.1 Flash model, served by Azure, with a 1M-token context.', 'preview', 1000000, 128000, null, '{text}', '{text}', '{"chat":true,"streaming":true,"tools":true}', '1017', null, 1.00, 4.00, null, false),
 ('fw-deepseek-v4.1-flash', 'FW-DeepSeek-V4.1-Flash', 'DeepSeek V4.1 Flash (Fireworks)', 'DeepSeek', 'deepseek', 'DeepSeek V4.1 Flash hosted by Fireworks on Azure AI Foundry; accepts images.', 'ga', 1048576, null, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 ('deepseek-v3.2', 'DeepSeek-V3.2', 'DeepSeek V3.2', 'DeepSeek', 'deepseek', 'DeepSeek V3.2 sold directly by Azure, with tool calling.', 'ga', 128000, 128000, null, '{text}', '{text}', '{"chat":true,"streaming":true,"tools":true}', null, null, 1.00, 4.00, null, false),
 -- Zhipu (GLM)
 ('fw-glm-5.3', 'FW-GLM-5.3', 'GLM 5.3 (Fireworks)', 'Zhipu AI', 'glm', 'Zhipu''s GLM 5.3 hosted by Fireworks on Azure AI Foundry, with a 1M-token context.', 'ga', 1048576, null, null, '{text}', '{text}', '{"chat":true,"streaming":true}', null, null, 1.00, 4.00, null, false),
 ('fw-glm-5.3-flash', 'FW-GLM-5.3-Flash', 'GLM 5.3 Flash (Fireworks)', 'Zhipu AI', 'glm', 'A faster GLM 5.3 that also accepts images, hosted by Fireworks on Azure AI Foundry.', 'ga', 1048576, null, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 -- Muse
 ('muse-glimmer-30b', 'muse-glimmer-30b', 'Muse Glimmer 30B', 'Muse', 'muse', 'Muse Glimmer 30B, a compact model that accepts text and images, served by Azure.', 'ga', 131072, null, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 ('fw-muse-glimmer-30b', 'FW-Muse-Glimmer-30B', 'Muse Glimmer 30B (Fireworks)', 'Muse', 'muse', 'Muse Glimmer 30B hosted by Fireworks on Azure AI Foundry.', 'ga', 131072, null, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 -- Microsoft
 ('mai-thinking-1', 'MAI-Thinking-1', 'MAI Thinking 1', 'Microsoft', 'mai', 'Microsoft''s own reasoning model, served by Azure, with tool calling.', 'preview', 256000, 64000, null, '{text}', '{text}', '{"chat":true,"streaming":true,"tools":true,"reasoning":true}', null, null, 1.00, 4.00, null, false),
 -- Mistral
 ('mistral-large-4-latest', 'mistral-large-4-latest', 'Mistral Large 4', 'Mistral AI', 'mistral', 'Mistral''s flagship Large 4 model, served by Azure; accepts text and images.', 'preview', 128000, 4096, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true,"tools":true}', null, null, 1.00, 4.00, null, false),
 -- Meta (Llama)
 ('llama-3.3-70b-instruct', 'Llama-3.3-70B-Instruct', 'Llama 3.3 70B Instruct', 'Meta', 'llama', 'Meta''s open Llama 3.3 70B instruction model, sold directly by Azure. No tool calling.', 'ga', 128000, 8192, null, '{text}', '{text}', '{"chat":true,"streaming":true}', null, null, 1.00, 4.00, null, false),
 ('llama-4-maverick', 'Llama-4-Maverick-17B-128E-Instruct-FP8', 'Llama 4 Maverick', 'Meta', 'llama', 'Meta''s Llama 4 Maverick, sold directly by Azure: text and images with a 1M-token context. No tool calling.', 'ga', 1000000, null, null, '{text,image}', '{text}', '{"chat":true,"streaming":true,"vision":true}', null, null, 1.00, 4.00, null, false),
 -- Cohere
 ('cohere-command-a', 'Cohere-command-a', 'Cohere Command A', 'Cohere', 'command', 'Cohere''s Command A, sold directly by Azure, built for business tasks and tool use.', 'ga', 131072, 8182, null, '{text}', '{text}', '{"chat":true,"streaming":true,"tools":true}', null, null, 1.00, 4.00, null, false);

insert into public.models (public_name, display_name, vendor, family, description, lifecycle, context_length, max_output_tokens, max_input_tokens,
                           input_modalities, output_modalities, capabilities, version, training_cutoff)
select public_name, display_name, vendor, family, description, lifecycle, context_length, max_output, max_input, inputs, outputs, caps, version, cutoff
  from azure_seed
on conflict (public_name) where owner_org_id is null do nothing;

insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, cached_input_price, verified_at)
select m.id, 'azure-openai', s.deployment, 1, s.input_price, s.output_price, s.cached_price, case when s.verified then now() end
  from azure_seed s join public.models m on m.public_name = s.public_name and m.owner_org_id is null
on conflict (model_id, provider, provider_model_id) do nothing;

drop table azure_seed;

-- ---------------------------------------------------------------- public catalog: new details + price verification
drop function public.model_catalog(uuid);
drop function catalog_api.model_catalog(uuid);

create function catalog_api.model_catalog(p_org uuid)
returns table (
  public_name text, display_name text, vendor text, family text, description text, released_at date, status text,
  capabilities jsonb, context_length int, max_output_tokens int, owned_by_org boolean,
  provider text, priority int, input_price numeric, output_price numeric, cached_input_price numeric, region text, trains_on_data boolean,
  markup_pct numeric,
  lifecycle text, version text, input_modalities text[], output_modalities text[], max_input_tokens int, training_cutoff date, price_verified boolean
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
           m.lifecycle, m.version, m.input_modalities, m.output_modalities, m.max_input_tokens, m.training_cutoff, r.verified_at is not null
      from public.models m
      join public.model_routes r on r.model_id = m.id and r.enabled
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
  lifecycle text, version text, input_modalities text[], output_modalities text[], max_input_tokens int, training_cutoff date, price_verified boolean
)
language sql stable security invoker set search_path = '' as $$ select * from catalog_api.model_catalog(p_org) $$;
revoke all on function public.model_catalog(uuid) from public;
grant execute on function public.model_catalog(uuid) to anon, authenticated, service_role;

-- ---------------------------------------------------------------- platform admin: provider prices (our cost, before markup)
create function private.platform_list_routes()
returns table (public_name text, display_name text, provider text, provider_model_id text, priority int,
               input_price numeric, output_price numeric, cached_input_price numeric, verified boolean, verified_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  return query select m.public_name, m.display_name, r.provider, r.provider_model_id, r.priority,
                      r.input_price, r.output_price, r.cached_input_price, r.verified_at is not null, r.verified_at
    from public.model_routes r join public.models m on m.id = r.model_id
   where m.owner_org_id is null
   order by (r.verified_at is not null), m.public_name, r.priority;
end $$;

create function private.platform_set_route_price(p_model text, p_provider text, p_input numeric, p_output numeric, p_cached numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  if p_input is null or p_output is null or p_input < 0 or p_output < 0 or p_input > 10000 or p_output > 10000 or (p_cached is not null and (p_cached < 0 or p_cached > 10000)) then
    raise exception 'prices are USD per 1M tokens, between 0 and 10000' using errcode = '22023';
  end if;
  update public.model_routes r set input_price = p_input, output_price = p_output, cached_input_price = p_cached,
         verified_at = now(), price_updated_by = (select auth.uid())
    from public.models m
   where m.id = r.model_id and m.owner_org_id is null and m.public_name = p_model and r.provider = p_provider;
  if not found then raise exception 'unknown model or provider' using errcode = '22023'; end if;
end $$;

revoke all on function private.platform_list_routes(), private.platform_set_route_price(text, text, numeric, numeric, numeric) from public, anon;
grant execute on function private.platform_list_routes(), private.platform_set_route_price(text, text, numeric, numeric, numeric) to authenticated;
create function public.platform_list_routes()
returns table (public_name text, display_name text, provider text, provider_model_id text, priority int,
               input_price numeric, output_price numeric, cached_input_price numeric, verified boolean, verified_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from private.platform_list_routes() $$;
create function public.platform_set_route_price(p_model text, p_provider text, p_input numeric, p_output numeric, p_cached numeric default null)
returns void language sql security invoker set search_path = '' as $$ select private.platform_set_route_price(p_model, p_provider, p_input, p_output, p_cached) $$;
revoke all on function public.platform_list_routes(), public.platform_set_route_price(text, text, numeric, numeric, numeric) from public, anon;
grant execute on function public.platform_list_routes(), public.platform_set_route_price(text, text, numeric, numeric, numeric) to authenticated;
