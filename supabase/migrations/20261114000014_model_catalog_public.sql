-- Module: public Models catalog (shadcn redesign, session 2).
-- Adds descriptive fields to models and ONE read-only function that anyone (also signed-out visitors) may call to browse the
-- catalog with CUSTOMER prices: provider cost x (1 + markup). It never returns provider_model_id or raw cost columns.

alter table public.models
  add column vendor text,
  add column description text,
  add column released_at date,
  add column status text not null default 'active' check (status in ('active', 'deprecated'));

-- seed the global catalog (release dates only where publicly known; unknown stays null and the UI shows a dash)
update public.models set vendor = 'OpenAI', released_at = date '2025-08-07',
  description = 'OpenAI''s flagship GPT-5 model for coding, reasoning and agentic tasks, with tools, vision and structured outputs.'
  where owner_org_id is null and public_name = 'gpt-5';
update public.models set vendor = 'OpenAI', released_at = date '2025-08-07',
  description = 'A faster, cheaper GPT-5 for well-defined tasks, keeping tools, vision and structured outputs.'
  where owner_org_id is null and public_name = 'gpt-5-mini';
update public.models set vendor = 'OpenAI', released_at = date '2025-08-07',
  description = 'The smallest and cheapest GPT-5, built for classification, extraction and other high-volume tasks.'
  where owner_org_id is null and public_name = 'gpt-5-nano';
update public.models set vendor = 'OpenAI', released_at = date '2024-01-25',
  description = 'A compact text embedding model for search, clustering and retrieval (RAG).'
  where owner_org_id is null and public_name = 'text-embedding-3-small';
update public.models set vendor = 'Anthropic',
  description = 'Anthropic''s most capable Claude model, for complex reasoning, long documents and demanding coding work.'
  where owner_org_id is null and public_name = 'claude-opus-5-5';
update public.models set vendor = 'Anthropic',
  description = 'A balanced Claude model: strong reasoning and coding at a lower price than Opus.'
  where owner_org_id is null and public_name = 'claude-sonnet-5-5';
update public.models set vendor = 'Anthropic',
  description = 'The fastest, most affordable Claude model, for real-time and high-volume work.'
  where owner_org_id is null and public_name = 'claude-haiku-5-5';
update public.models set vendor = 'Google', released_at = date '2025-06-17',
  description = 'Google''s most capable Gemini 2.5 model, with a 1M-token context for large documents and codebases.'
  where owner_org_id is null and public_name = 'gemini-2.5-pro';
update public.models set vendor = 'Google', released_at = date '2025-06-17',
  description = 'A fast, low-cost Gemini 2.5 model with a 1M-token context and built-in reasoning.'
  where owner_org_id is null and public_name = 'gemini-2.5-flash';
update public.models set vendor = 'DeepSeek',
  description = 'DeepSeek''s general chat model: capable and very low cost.'
  where owner_org_id is null and public_name = 'deepseek-chat';
update public.models set vendor = 'DeepSeek',
  description = 'DeepSeek''s reasoning model, which thinks step by step before answering.'
  where owner_org_id is null and public_name = 'deepseek-reasoner';

-- A dedicated, non-exposed schema holding only this function: signed-out visitors (anon) get USAGE on it without gaining access
-- to anything in `private`.
create schema if not exists catalog_api;
revoke all on schema catalog_api from public;
grant usage on schema catalog_api to anon, authenticated, service_role;

create function catalog_api.model_catalog(p_org uuid)
returns table (
  public_name text, display_name text, vendor text, family text, description text, released_at date, status text,
  capabilities jsonb, context_length int, max_output_tokens int, owned_by_org boolean,
  provider text, priority int, input_price numeric, output_price numeric, cached_input_price numeric, region text, trains_on_data boolean,
  markup_pct numeric
)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_member boolean := p_org is not null and private.has_role(p_org, array['owner','admin','developer','analyst','billing']);
  v_markup numeric;
begin
  -- the caller's own org markup when they are a member; otherwise the platform default
  select coalesce(case when v_member then ob.markup_pct end, s.default_markup_pct) into v_markup
    from public.billing_settings s left join public.org_billing ob on ob.org_id = p_org where s.id = 1;
  return query
    select m.public_name, m.display_name, m.vendor, m.family, m.description, m.released_at, m.status,
           m.capabilities, m.context_length, m.max_output_tokens, m.owner_org_id is not null,
           r.provider, r.priority,
           round(r.input_price * (1 + v_markup / 100), 6), round(r.output_price * (1 + v_markup / 100), 6),
           round(r.cached_input_price * (1 + v_markup / 100), 6), r.region, r.trains_on_data,
           v_markup
      from public.models m
      join public.model_routes r on r.model_id = m.id and r.enabled
     where m.enabled and (m.owner_org_id is null or (v_member and m.owner_org_id = p_org))
     order by m.vendor nulls last, m.public_name, r.priority;
end $$;
revoke all on function catalog_api.model_catalog(uuid) from public;
grant execute on function catalog_api.model_catalog(uuid) to anon, authenticated, service_role;

-- the callable wrapper (PostgREST exposes `public`): SECURITY INVOKER, it only forwards
create function public.model_catalog(p_org uuid default null)
returns table (
  public_name text, display_name text, vendor text, family text, description text, released_at date, status text,
  capabilities jsonb, context_length int, max_output_tokens int, owned_by_org boolean,
  provider text, priority int, input_price numeric, output_price numeric, cached_input_price numeric, region text, trains_on_data boolean,
  markup_pct numeric
)
language sql stable security invoker set search_path = '' as $$ select * from catalog_api.model_catalog(p_org) $$;
revoke all on function public.model_catalog(uuid) from public;
grant execute on function public.model_catalog(uuid) to anon, authenticated, service_role;
