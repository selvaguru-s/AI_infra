-- Catalog admin, session A (plan: docs/plans/2026-11-19-catalog-admin-and-provider-offers.md).
--   * public.providers: ONE place for provider names, badges and on/off (names were hard-coded in five places). Adding a provider row does NOT make
--     the gateway able to call it (an adapter is code): kind 'built-in' marks the ones that have an adapter, and only a migration may set it.
--   * public.catalog_changes: a history of every change to providers, public models, their provider routes and aliases (who, what, before, after),
--     written by triggers so migrations and the admin functions are both covered.
--   * platform-admin functions: save provider / model / ONE route / alias, reorder a model's routes, list the whole catalog, list the history, undo a change.
--   * model_aliases.enabled; a model, an alias or a provider is switched off, never deleted.
--   * model_catalog (public) also returns route_id, provider_name and provider_badge and hides switched-off providers.
-- Everything follows the existing pattern: definer implementation in `private`, invoker wrapper in `public`, `is_platform_admin()` check (42501).

-- ---------------------------------------------------------------- providers
create table public.providers (
  id text primary key check (id ~ '^[a-z0-9_-]+$' and length(id) <= 40),
  display_name text not null check (length(btrim(display_name)) between 1 and 60),
  badge text not null check (badge ~ '^[A-Za-z0-9]{1,3}$'),                  -- the small letter badge shown instead of a logo
  website text check (website is null or website ~ '^https://[A-Za-z0-9.-]+(/.*)?$'),
  kind text not null default 'other' check (kind in ('built-in', 'other')),   -- built-in = the gateway has code to call it
  enabled boolean not null default true,
  sort int not null default 100 check (sort between 0 and 10000),
  notes text check (notes is null or length(notes) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
alter table public.providers enable row level security;
alter table public.providers force row level security;
revoke all on public.providers from anon, authenticated;
grant select on public.providers to authenticated;
create policy providers_select on public.providers for select to authenticated using (true);

insert into public.providers (id, display_name, badge, website, kind, sort) values
  ('azure-openai', 'Azure OpenAI',   'AZ',  'https://azure.microsoft.com/products/ai-services/openai-service', 'built-in', 10),
  ('openai',       'OpenAI',         'OA',  'https://openai.com',                                              'built-in', 20),
  ('anthropic',    'Anthropic',      'AN',  'https://www.anthropic.com',                                       'built-in', 30),
  ('bedrock',      'Amazon Bedrock', 'AWS', 'https://aws.amazon.com/bedrock',                                  'built-in', 40),
  ('google',       'Google Gemini',  'G',   'https://ai.google.dev',                                           'built-in', 50),
  ('deepseek',     'DeepSeek',       'DS',  'https://www.deepseek.com',                                        'built-in', 60);

-- every route's provider must be a known provider (all existing routes use one of the six above)
alter table public.model_routes add constraint model_routes_provider_fk foreign key (provider) references public.providers (id);

-- a provider/model request ("bedrock/gpt-5") is read by the part before the first slash, so a public model or alias name never contains one
alter table public.models add constraint models_public_name_no_slash check (owner_org_id is not null or public_name !~ '/');
alter table public.model_aliases add constraint model_aliases_no_slash check (alias !~ '/');
alter table public.model_aliases add column enabled boolean not null default true;

-- ---------------------------------------------------------------- history
create table public.catalog_changes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor uuid references auth.users(id) on delete set null,      -- null = a migration or the service role
  entity text not null check (entity in ('provider', 'model', 'route', 'alias')),
  row_id text not null,
  label text not null,                                          -- human words: "gpt-5 on azure-openai"
  action text not null check (action in ('insert', 'update', 'enable', 'disable', 'reorder', 'delete')),
  before jsonb,
  after jsonb,
  note text
);
create index catalog_changes_at_idx on public.catalog_changes (id desc);
create index catalog_changes_row_idx on public.catalog_changes (entity, row_id, id desc);
alter table public.catalog_changes enable row level security;
alter table public.catalog_changes force row level security;
revoke all on public.catalog_changes from anon, authenticated;   -- read only through platform_list_changes (platform admins)

-- the trigger: one history row per real change. gw.catalog_quiet = '1' (set by the reorder function) skips it, gw.catalog_note adds a note.
create function private.log_catalog_change() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_noise text[] := array['updated_at', 'updated_by', 'price_updated_by'];
  v_entity text; v_id text; v_label text; v_action text; v_owner text; v_model text;
  v_a jsonb; v_b jsonb;
begin
  if coalesce(current_setting('gw.catalog_quiet', true), '') = '1' then return null; end if;
  if tg_table_name = 'providers' then
    v_entity := 'provider'; v_id := v_row ->> 'id'; v_label := v_row ->> 'display_name';
  elsif tg_table_name = 'models' then
    if v_row ->> 'owner_org_id' is not null then return null; end if;      -- tenant-owned models are not platform-managed
    v_entity := 'model'; v_id := v_row ->> 'id'; v_label := v_row ->> 'public_name';
  elsif tg_table_name = 'model_routes' then
    select m.public_name, m.owner_org_id::text into v_model, v_owner from public.models m where m.id = (v_row ->> 'model_id')::uuid;
    if v_model is null or v_owner is not null then return null; end if;
    v_entity := 'route'; v_id := v_row ->> 'id'; v_label := v_model || ' on ' || (v_row ->> 'provider');
  else
    select m.public_name, m.owner_org_id::text into v_model, v_owner from public.models m where m.id = (v_row ->> 'model_id')::uuid;
    if v_model is null or v_owner is not null then return null; end if;
    v_entity := 'alias'; v_id := v_row ->> 'alias'; v_label := (v_row ->> 'alias') || ' -> ' || v_model;
  end if;
  if tg_op = 'INSERT' then v_action := 'insert';
  elsif tg_op = 'DELETE' then v_action := 'delete';
  else
    v_a := v_old - v_noise; v_b := v_new - v_noise;
    if v_a = v_b then return null; end if;                                   -- nothing real changed
    if (v_a - 'enabled') = (v_b - 'enabled') then v_action := case when (v_new ->> 'enabled')::boolean then 'enable' else 'disable' end;
    elsif (v_a - 'priority') = (v_b - 'priority') then v_action := 'reorder';
    else v_action := 'update'; end if;
  end if;
  insert into public.catalog_changes (actor, entity, row_id, label, action, before, after, note)
  values ((select auth.uid()), v_entity, v_id, v_label, v_action, v_old, v_new, nullif(current_setting('gw.catalog_note', true), ''));
  return null;
end $$;
revoke all on function private.log_catalog_change() from public, anon, authenticated;
create trigger providers_changes after insert or update or delete on public.providers for each row execute function private.log_catalog_change();
create trigger models_changes after insert or update or delete on public.models for each row execute function private.log_catalog_change();
create trigger model_routes_changes after insert or update or delete on public.model_routes for each row execute function private.log_catalog_change();
create trigger model_aliases_changes after insert or update or delete on public.model_aliases for each row execute function private.log_catalog_change();

-- ---------------------------------------------------------------- admin functions (all: platform admins only)
create function private.platform_guard() returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
end $$;
revoke all on function private.platform_guard() from public, anon, authenticated;

-- small helpers: read a key from the patch (null when absent or json null)
create function private.pj_text(p jsonb, k text) returns text language sql immutable set search_path = '' as $$ select nullif(btrim(p ->> k), '') $$;
revoke all on function private.pj_text(jsonb, text) from public, anon, authenticated;

create function private.platform_save_provider(p_id text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_row public.providers; v_new boolean;
begin
  perform private.platform_guard();
  if p_id is null or p_id !~ '^[a-z0-9_-]{1,40}$' then raise exception 'provider id: lowercase letters, digits, - and _ (at most 40)' using errcode = '22023'; end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'send the fields as a JSON object' using errcode = '22023'; end if;
  select * into v_row from public.providers where id = p_id for update;
  v_new := not found;
  if v_new then
    if private.pj_text(p_data, 'display_name') is null then raise exception 'a provider needs a display name' using errcode = '22023'; end if;
    insert into public.providers (id, display_name, badge, website, kind, enabled, sort, notes, updated_by)
    values (p_id, private.pj_text(p_data, 'display_name'),
            coalesce(private.pj_text(p_data, 'badge'), upper(left(regexp_replace(private.pj_text(p_data, 'display_name'), '[^A-Za-z0-9]', '', 'g'), 2))),
            private.pj_text(p_data, 'website'), 'other',            -- kind is never set from outside: only a migration can say "the gateway has code for it"
            coalesce((p_data ->> 'enabled')::boolean, true), coalesce((p_data ->> 'sort')::int, 100), private.pj_text(p_data, 'notes'), (select auth.uid()))
    returning * into v_row;
  else
    update public.providers p set
      display_name = case when p_data ? 'display_name' then coalesce(private.pj_text(p_data, 'display_name'), p.display_name) else p.display_name end,
      badge = case when p_data ? 'badge' then coalesce(private.pj_text(p_data, 'badge'), p.badge) else p.badge end,
      website = case when p_data ? 'website' then private.pj_text(p_data, 'website') else p.website end,
      enabled = case when p_data ? 'enabled' then (p_data ->> 'enabled')::boolean else p.enabled end,
      sort = case when p_data ? 'sort' then (p_data ->> 'sort')::int else p.sort end,
      notes = case when p_data ? 'notes' then private.pj_text(p_data, 'notes') else p.notes end,
      updated_at = now(), updated_by = (select auth.uid())
    where p.id = p_id returning * into v_row;
  end if;
  return to_jsonb(v_row);
end $$;

create function private.platform_save_model(p_name text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_row public.models; v_found boolean; v_caps jsonb; v_in text[]; v_out text[];
  v_ok_mod constant text[] := array['text', 'image', 'audio', 'video', 'embedding', 'file'];
begin
  perform private.platform_guard();
  if p_name is null or p_name !~ '^[a-z0-9][a-z0-9._-]{0,98}$' then
    raise exception 'model name: lowercase letters, digits, . _ - (no spaces or slashes, at most 99)' using errcode = '22023';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'send the fields as a JSON object' using errcode = '22023'; end if;
  if p_data ? 'capabilities' then
    v_caps := p_data -> 'capabilities';
    if jsonb_typeof(v_caps) <> 'object' or exists (select 1 from jsonb_each(v_caps) e where e.key <> all (array['chat','tools','vision','json','streaming','embeddings','reasoning']) or jsonb_typeof(e.value) <> 'boolean') then
      raise exception 'capabilities: chat, tools, vision, json, streaming, embeddings, reasoning, each true or false' using errcode = '22023';
    end if;
  end if;
  if p_data ? 'input_modalities' then v_in := array(select jsonb_array_elements_text(p_data -> 'input_modalities')); end if;
  if p_data ? 'output_modalities' then v_out := array(select jsonb_array_elements_text(p_data -> 'output_modalities')); end if;
  if (v_in is not null and (cardinality(v_in) = 0 or not v_in <@ v_ok_mod)) or (v_out is not null and (cardinality(v_out) = 0 or not v_out <@ v_ok_mod)) then
    raise exception 'modalities must be one or more of text, image, audio, video, embedding, file' using errcode = '22023';
  end if;
  select * into v_row from public.models where public_name = p_name and owner_org_id is null for update;
  v_found := found;
  if not v_found then
    if exists (select 1 from public.model_aliases where alias = p_name) then raise exception 'an alias with this name already exists' using errcode = '22023'; end if;
    if private.pj_text(p_data, 'display_name') is null or (p_data ->> 'context_length') is null then
      raise exception 'a new model needs a display name and a context length' using errcode = '22023';
    end if;
    insert into public.models (public_name, display_name, vendor, family, description, released_at, status, lifecycle, version, capabilities, context_length,
                               max_output_tokens, max_input_tokens, input_modalities, output_modalities, training_cutoff, enabled)
    values (p_name, private.pj_text(p_data, 'display_name'), private.pj_text(p_data, 'vendor'), private.pj_text(p_data, 'family'), private.pj_text(p_data, 'description'),
            (p_data ->> 'released_at')::date, coalesce(private.pj_text(p_data, 'status'), 'active'), coalesce(private.pj_text(p_data, 'lifecycle'), 'ga'), private.pj_text(p_data, 'version'),
            coalesce(v_caps, '{"chat":true,"streaming":true}'::jsonb), (p_data ->> 'context_length')::int, (p_data ->> 'max_output_tokens')::int, (p_data ->> 'max_input_tokens')::int,
            coalesce(v_in, array['text']), coalesce(v_out, array['text']), (p_data ->> 'training_cutoff')::date, coalesce((p_data ->> 'enabled')::boolean, true))
    returning * into v_row;
  else
    update public.models m set
      display_name = case when p_data ? 'display_name' then coalesce(private.pj_text(p_data, 'display_name'), m.display_name) else m.display_name end,
      vendor = case when p_data ? 'vendor' then private.pj_text(p_data, 'vendor') else m.vendor end,
      family = case when p_data ? 'family' then private.pj_text(p_data, 'family') else m.family end,
      description = case when p_data ? 'description' then private.pj_text(p_data, 'description') else m.description end,
      released_at = case when p_data ? 'released_at' then (p_data ->> 'released_at')::date else m.released_at end,
      status = case when p_data ? 'status' then private.pj_text(p_data, 'status') else m.status end,
      lifecycle = case when p_data ? 'lifecycle' then private.pj_text(p_data, 'lifecycle') else m.lifecycle end,
      version = case when p_data ? 'version' then private.pj_text(p_data, 'version') else m.version end,
      capabilities = coalesce(v_caps, m.capabilities),
      context_length = case when p_data ? 'context_length' then (p_data ->> 'context_length')::int else m.context_length end,
      max_output_tokens = case when p_data ? 'max_output_tokens' then (p_data ->> 'max_output_tokens')::int else m.max_output_tokens end,
      max_input_tokens = case when p_data ? 'max_input_tokens' then (p_data ->> 'max_input_tokens')::int else m.max_input_tokens end,
      input_modalities = coalesce(v_in, m.input_modalities), output_modalities = coalesce(v_out, m.output_modalities),
      training_cutoff = case when p_data ? 'training_cutoff' then (p_data ->> 'training_cutoff')::date else m.training_cutoff end,
      enabled = case when p_data ? 'enabled' then (p_data ->> 'enabled')::boolean else m.enabled end,
      updated_at = now()
    where m.id = v_row.id returning * into v_row;
  end if;
  return to_jsonb(v_row);
end $$;

-- ONE route, addressed by its id (the older platform_set_route_price changes every route of a provider at once)
create function private.platform_save_route(p_route uuid, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_row public.model_routes; v_model public.models; v_old public.model_routes;
  v_in numeric; v_out numeric; v_cached numeric; v_changed boolean; v_verified timestamptz; v_pmid text; v_region text;
begin
  perform private.platform_guard();
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'send the fields as a JSON object' using errcode = '22023'; end if;
  v_pmid := private.pj_text(p_data, 'provider_model_id');
  if v_pmid is not null and v_pmid !~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$' then raise exception 'the provider''s model id has characters that are not allowed' using errcode = '22023'; end if;
  v_region := private.pj_text(p_data, 'region');
  if v_region is not null and v_region !~ '^[a-z0-9-]{1,40}$' then raise exception 'region: lowercase letters, digits and - (for example us, eu, global)' using errcode = '22023'; end if;
  if p_data ? 'input_price' then v_in := (p_data ->> 'input_price')::numeric; end if;
  if p_data ? 'output_price' then v_out := (p_data ->> 'output_price')::numeric; end if;
  if p_data ? 'cached_input_price' then v_cached := (p_data ->> 'cached_input_price')::numeric; end if;
  if (v_in is not null and (v_in < 0 or v_in > 10000)) or (v_out is not null and (v_out < 0 or v_out > 10000)) or (v_cached is not null and (v_cached < 0 or v_cached > 10000)) then
    raise exception 'prices are USD per 1M tokens, between 0 and 10000' using errcode = '22023';
  end if;
  if p_route is null then
    select * into v_model from public.models where public_name = private.pj_text(p_data, 'model') and owner_org_id is null;
    if not found then raise exception 'unknown model' using errcode = '22023'; end if;
    if not exists (select 1 from public.providers where id = private.pj_text(p_data, 'provider')) then raise exception 'unknown provider' using errcode = '22023'; end if;
    if v_pmid is null or v_in is null or v_out is null then raise exception 'a new offer needs the provider''s model id, an input price and an output price' using errcode = '22023'; end if;
    v_verified := case when coalesce((p_data ->> 'verified')::boolean, false) then now() end;
    begin
      insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, cached_input_price, region, trains_on_data, enabled, verified_at, price_updated_by)
      values (v_model.id, private.pj_text(p_data, 'provider'), v_pmid,
              coalesce((select max(r.priority) from public.model_routes r where r.model_id = v_model.id), 0) + 1,
              v_in, v_out, v_cached, coalesce(v_region, 'global'), coalesce((p_data ->> 'trains_on_data')::boolean, false), coalesce((p_data ->> 'enabled')::boolean, true), v_verified, (select auth.uid()))
      returning * into v_row;
    exception when unique_violation then
      raise exception 'this model already has an offer with that provider and model id' using errcode = '23505';
    end;
  else
    select r.* into v_old from public.model_routes r join public.models m on m.id = r.model_id where r.id = p_route and m.owner_org_id is null for update of r;
    if not found then raise exception 'unknown offer' using errcode = '22023'; end if;
    if private.pj_text(p_data, 'provider') is not null and private.pj_text(p_data, 'provider') <> v_old.provider then raise exception 'the provider of an offer cannot change: add a new offer instead' using errcode = '22023'; end if;
    v_changed := (v_in is not null and v_in <> v_old.input_price) or (v_out is not null and v_out <> v_old.output_price) or (p_data ? 'cached_input_price' and v_cached is distinct from v_old.cached_input_price);
    -- a changed price is no longer "checked" unless the admin says so; an unchanged price keeps its mark
    v_verified := case when p_data ? 'verified' then (case when (p_data ->> 'verified')::boolean then coalesce(case when not v_changed then v_old.verified_at end, now()) end)
                       when v_changed then null else v_old.verified_at end;
    begin
      update public.model_routes r set
        provider_model_id = coalesce(v_pmid, r.provider_model_id), input_price = coalesce(v_in, r.input_price), output_price = coalesce(v_out, r.output_price),
        cached_input_price = case when p_data ? 'cached_input_price' then v_cached else r.cached_input_price end,
        region = coalesce(v_region, r.region), trains_on_data = coalesce((p_data ->> 'trains_on_data')::boolean, r.trains_on_data),
        enabled = coalesce((p_data ->> 'enabled')::boolean, r.enabled), verified_at = v_verified,
        price_updated_by = case when v_changed or p_data ? 'verified' then (select auth.uid()) else r.price_updated_by end
      where r.id = p_route returning * into v_row;
    exception when unique_violation then
      raise exception 'this model already has an offer with that provider and model id' using errcode = '23505';
    end;
  end if;
  return to_jsonb(v_row) || jsonb_build_object('model', (select m.public_name from public.models m where m.id = v_row.model_id));
end $$;

-- the order IS the failover order: priority 1 is tried first. One history entry for the whole change (so one undo restores it).
create function private.platform_reorder_routes(p_model text, p_route_ids uuid[]) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_model public.models; v_before jsonb; v_after jsonb;
begin
  perform private.platform_guard();
  select * into v_model from public.models where public_name = p_model and owner_org_id is null;
  if not found then raise exception 'unknown model' using errcode = '22023'; end if;
  perform 1 from public.model_routes where model_id = v_model.id for update;
  if p_route_ids is null or cardinality(p_route_ids) <> (select count(*) from public.model_routes where model_id = v_model.id)
     or exists (select 1 from unnest(p_route_ids) x where not exists (select 1 from public.model_routes r where r.id = x and r.model_id = v_model.id))
     or (select count(distinct x) from unnest(p_route_ids) x) <> cardinality(p_route_ids) then
    raise exception 'send every offer of the model exactly once' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'provider', r.provider) order by r.priority), '[]') into v_before from public.model_routes r where r.model_id = v_model.id;
  perform set_config('gw.catalog_quiet', '1', true);
  update public.model_routes set priority = priority + 1000 where model_id = v_model.id;         -- priority is unique per model: move out of the way first
  update public.model_routes r set priority = o.n from unnest(p_route_ids) with ordinality o(id, n) where r.id = o.id;
  perform set_config('gw.catalog_quiet', '', true);
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'provider', r.provider) order by r.priority), '[]') into v_after from public.model_routes r where r.model_id = v_model.id;
  if v_before is distinct from v_after then
    insert into public.catalog_changes (actor, entity, row_id, label, action, before, after, note)
    values ((select auth.uid()), 'model', v_model.id::text, v_model.public_name || ': provider order', 'reorder', jsonb_build_object('order', v_before), jsonb_build_object('order', v_after),
            nullif(current_setting('gw.catalog_note', true), ''));
  end if;
  return v_after;
end $$;

create function private.platform_save_alias(p_alias text, p_model text, p_enabled boolean default true) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_model public.models; v_row public.model_aliases;
begin
  perform private.platform_guard();
  if p_alias is null or p_alias !~ '^[a-z0-9][a-z0-9._-]{0,98}$' then raise exception 'alias: lowercase letters, digits, . _ - (no spaces or slashes)' using errcode = '22023'; end if;
  select * into v_model from public.models where public_name = p_model and owner_org_id is null;
  if not found then raise exception 'unknown model' using errcode = '22023'; end if;
  if exists (select 1 from public.models where public_name = p_alias and owner_org_id is null) then raise exception 'a model with this name already exists' using errcode = '22023'; end if;
  insert into public.model_aliases (alias, model_id, enabled) values (p_alias, v_model.id, coalesce(p_enabled, true))
  on conflict (alias) do update set model_id = excluded.model_id, enabled = excluded.enabled
  returning * into v_row;
  return to_jsonb(v_row) || jsonb_build_object('model', v_model.public_name);
end $$;

-- everything the admin page needs in one call, switched-off rows included
create function private.platform_list_catalog() returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform private.platform_guard();
  return jsonb_build_object(
    'providers', (select coalesce(jsonb_agg(to_jsonb(p) order by p.sort, p.id), '[]') from public.providers p),
    'models', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'public_name', m.public_name, 'display_name', m.display_name, 'vendor', m.vendor, 'family', m.family,
                'description', m.description, 'released_at', m.released_at, 'status', m.status, 'lifecycle', m.lifecycle, 'version', m.version, 'capabilities', m.capabilities,
                'context_length', m.context_length, 'max_output_tokens', m.max_output_tokens, 'max_input_tokens', m.max_input_tokens, 'input_modalities', m.input_modalities,
                'output_modalities', m.output_modalities, 'training_cutoff', m.training_cutoff, 'enabled', m.enabled) order by m.vendor nulls last, m.public_name), '[]')
               from public.models m where m.owner_org_id is null),
    'routes', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'model', m.public_name, 'provider', r.provider, 'provider_model_id', r.provider_model_id, 'priority', r.priority,
                'input_price', r.input_price, 'output_price', r.output_price, 'cached_input_price', r.cached_input_price, 'region', r.region, 'trains_on_data', r.trains_on_data,
                'enabled', r.enabled, 'verified_at', r.verified_at) order by m.public_name, r.priority), '[]')
               from public.model_routes r join public.models m on m.id = r.model_id where m.owner_org_id is null),
    'aliases', (select coalesce(jsonb_agg(jsonb_build_object('alias', a.alias, 'model', m.public_name, 'enabled', a.enabled) order by a.alias), '[]')
               from public.model_aliases a join public.models m on m.id = a.model_id where m.owner_org_id is null));
end $$;

create function private.platform_list_changes(p_limit int default 50, p_before bigint default null)
returns table (id bigint, at timestamptz, actor_email text, entity text, row_id text, label text, action text, before jsonb, after jsonb, note text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform private.platform_guard();
  return query select c.id, c.at, u.email::text, c.entity, c.row_id, c.label, c.action, c.before, c.after, c.note
    from public.catalog_changes c left join auth.users u on u.id = c.actor
   where p_before is null or c.id < p_before
   order by c.id desc limit least(greatest(coalesce(p_limit, 50), 1), 200);
end $$;

-- Undo restores the "before" of ONE change. It refuses when the row was changed again afterwards (an undo never overwrites a newer edit).
-- Undoing an insert switches the thing off (nothing is ever deleted).
create function private.platform_undo_change(p_id bigint) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  c public.catalog_changes; v_noise text[] := array['updated_at', 'updated_by', 'price_updated_by'];
  v_now jsonb; v_model public.models; r jsonb; v_ids uuid[];
begin
  perform private.platform_guard();
  select * into c from public.catalog_changes where id = p_id for update;
  if not found then raise exception 'unknown change' using errcode = '22023'; end if;
  if c.action = 'delete' then raise exception 'a deleted row cannot be restored from here' using errcode = '22023'; end if;
  perform set_config('gw.catalog_note', 'undo of change #' || p_id, true);
  if c.entity = 'provider' then
    select to_jsonb(p) into v_now from public.providers p where p.id = c.row_id;
  elsif c.entity = 'model' and c.action <> 'reorder' then
    select to_jsonb(m) into v_now from public.models m where m.id = c.row_id::uuid;
  elsif c.entity = 'route' then
    select to_jsonb(x) into v_now from public.model_routes x where x.id = c.row_id::uuid;
  elsif c.entity = 'alias' then
    select to_jsonb(a) into v_now from public.model_aliases a where a.alias = c.row_id;
  end if;

  if c.action = 'reorder' then
    select * into v_model from public.models where id = c.row_id::uuid;
    select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'provider', x.provider) order by x.priority), '[]') into v_now from public.model_routes x where x.model_id = v_model.id;
    if v_now is distinct from (c.after -> 'order') then raise exception 'the order was changed again after this edit; undo the newer change first'; end if;
    select array(select (e ->> 'id')::uuid from jsonb_array_elements(c.before -> 'order') e) into v_ids;
    perform private.platform_reorder_routes(v_model.public_name, v_ids);
    return jsonb_build_object('undone', p_id);
  end if;

  if v_now is null then raise exception 'the row no longer exists' using errcode = '22023'; end if;
  if (v_now - v_noise) is distinct from (c.after - v_noise) then
    raise exception 'this was changed again after this edit; undo the newer change first';
  end if;
  if c.action = 'insert' then
    -- "undo a creation" = switch it off
    if c.entity = 'provider' then update public.providers set enabled = false, updated_at = now(), updated_by = (select auth.uid()) where id = c.row_id;
    elsif c.entity = 'model' then update public.models set enabled = false, updated_at = now() where id = c.row_id::uuid;
    elsif c.entity = 'route' then update public.model_routes set enabled = false, price_updated_by = (select auth.uid()) where id = c.row_id::uuid;
    else update public.model_aliases set enabled = false where alias = c.row_id; end if;
    return jsonb_build_object('undone', p_id, 'switched_off', true);
  end if;
  r := c.before;
  if c.entity = 'provider' then
    update public.providers p set display_name = x.display_name, badge = x.badge, website = x.website, enabled = x.enabled, sort = x.sort, notes = x.notes, updated_at = now(), updated_by = (select auth.uid())
      from jsonb_populate_record(null::public.providers, r) x where p.id = c.row_id;
  elsif c.entity = 'model' then
    update public.models m set display_name = x.display_name, vendor = x.vendor, family = x.family, description = x.description, released_at = x.released_at, status = x.status, lifecycle = x.lifecycle,
           version = x.version, capabilities = x.capabilities, context_length = x.context_length, max_output_tokens = x.max_output_tokens, max_input_tokens = x.max_input_tokens,
           input_modalities = x.input_modalities, output_modalities = x.output_modalities, training_cutoff = x.training_cutoff, enabled = x.enabled, updated_at = now()
      from jsonb_populate_record(null::public.models, r) x where m.id = c.row_id::uuid;
  elsif c.entity = 'route' then
    update public.model_routes m set provider_model_id = x.provider_model_id, input_price = x.input_price, output_price = x.output_price, cached_input_price = x.cached_input_price,
           region = x.region, trains_on_data = x.trains_on_data, enabled = x.enabled, verified_at = x.verified_at, price_updated_by = (select auth.uid())
      from jsonb_populate_record(null::public.model_routes, r) x where m.id = c.row_id::uuid;
  else
    update public.model_aliases a set model_id = x.model_id, enabled = x.enabled from jsonb_populate_record(null::public.model_aliases, r) x where a.alias = c.row_id;
  end if;
  return jsonb_build_object('undone', p_id);
end $$;

revoke all on function private.platform_save_provider(text, jsonb), private.platform_save_model(text, jsonb), private.platform_save_route(uuid, jsonb),
  private.platform_reorder_routes(text, uuid[]), private.platform_save_alias(text, text, boolean), private.platform_list_catalog(), private.platform_list_changes(int, bigint),
  private.platform_undo_change(bigint) from public, anon;
grant execute on function private.platform_save_provider(text, jsonb), private.platform_save_model(text, jsonb), private.platform_save_route(uuid, jsonb),
  private.platform_reorder_routes(text, uuid[]), private.platform_save_alias(text, text, boolean), private.platform_list_catalog(), private.platform_list_changes(int, bigint),
  private.platform_undo_change(bigint) to authenticated;

create function public.platform_save_provider(p_id text, p_data jsonb) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_save_provider(p_id, p_data) $$;
create function public.platform_save_model(p_name text, p_data jsonb) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_save_model(p_name, p_data) $$;
create function public.platform_save_route(p_route uuid, p_data jsonb) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_save_route(p_route, p_data) $$;
create function public.platform_reorder_routes(p_model text, p_route_ids uuid[]) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_reorder_routes(p_model, p_route_ids) $$;
create function public.platform_save_alias(p_alias text, p_model text, p_enabled boolean default true) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_save_alias(p_alias, p_model, p_enabled) $$;
create function public.platform_list_catalog() returns jsonb language sql stable security invoker set search_path = '' as $$ select private.platform_list_catalog() $$;
create function public.platform_list_changes(p_limit int default 50, p_before bigint default null)
returns table (id bigint, at timestamptz, actor_email text, entity text, row_id text, label text, action text, before jsonb, after jsonb, note text)
language sql stable security invoker set search_path = '' as $$ select * from private.platform_list_changes(p_limit, p_before) $$;
create function public.platform_undo_change(p_id bigint) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_undo_change(p_id) $$;
revoke all on function public.platform_save_provider(text, jsonb), public.platform_save_model(text, jsonb), public.platform_save_route(uuid, jsonb), public.platform_reorder_routes(text, uuid[]),
  public.platform_save_alias(text, text, boolean), public.platform_list_catalog(), public.platform_list_changes(int, bigint), public.platform_undo_change(bigint) from public, anon;
grant execute on function public.platform_save_provider(text, jsonb), public.platform_save_model(text, jsonb), public.platform_save_route(uuid, jsonb), public.platform_reorder_routes(text, uuid[]),
  public.platform_save_alias(text, text, boolean), public.platform_list_catalog(), public.platform_list_changes(int, bigint), public.platform_undo_change(bigint) to authenticated;

-- ---------------------------------------------------------------- public catalog: route id, provider name and badge; switched-off providers are hidden
drop function public.model_catalog(uuid);
drop function catalog_api.model_catalog(uuid);

create function catalog_api.model_catalog(p_org uuid)
returns table (
  public_name text, display_name text, vendor text, family text, description text, released_at date, status text,
  capabilities jsonb, context_length int, max_output_tokens int, owned_by_org boolean,
  provider text, priority int, input_price numeric, output_price numeric, cached_input_price numeric, region text, trains_on_data boolean,
  markup_pct numeric,
  lifecycle text, version text, input_modalities text[], output_modalities text[], max_input_tokens int, training_cutoff date, price_verified boolean,
  route_id uuid, provider_name text, provider_badge text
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
           r.id, pr.display_name, pr.badge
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
  route_id uuid, provider_name text, provider_badge text
)
language sql stable security invoker set search_path = '' as $$ select * from catalog_api.model_catalog(p_org) $$;
revoke all on function public.model_catalog(uuid) from public;
grant execute on function public.model_catalog(uuid) to anon, authenticated, service_role;
