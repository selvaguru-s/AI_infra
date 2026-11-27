-- Module F11 (Phase 5): self-hosted providers (vLLM, OpenAI-compatible). The public catalog stays Azure-only; a provider with adapter = 'selfhost' may serve
-- ONLY customers' own (private) models.
--   * providers.adapter also accepts 'selfhost'. Operators create one with platform_save_provider; its id must be selfhost-<name> (the platform keys are
--     then SELFHOST_<NAME>_API_KEY and SELFHOST_<NAME>_BASE_URL).
--   * A route on a selfhost provider is valid only for a model with owner_org_id set (trigger on model_routes); a model with such a route can never
--     become public (trigger on models); a provider cannot become selfhost while a public model routes to it (trigger on providers).
--   * Customers cannot store a key for a selfhost provider: provider_credentials already accepts Azure providers only.

alter table public.providers drop constraint providers_adapter_check;
alter table public.providers add constraint providers_adapter_check check (adapter is null or adapter in ('azure', 'selfhost'));

create or replace function private.platform_save_provider(p_id text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_row public.providers; v_new boolean; v_adapter text;
begin
  perform private.platform_guard();
  if p_id is null or p_id !~ '^[a-z0-9_-]{1,40}$' then raise exception 'provider id: lowercase letters, digits, - and _ (at most 40)' using errcode = '22023'; end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'send the fields as a JSON object' using errcode = '22023'; end if;
  select * into v_row from public.providers where id = p_id for update;
  v_new := not found;
  if v_new then
    if private.pj_text(p_data, 'display_name') is null then raise exception 'a provider needs a display name' using errcode = '22023'; end if;
    v_adapter := private.pj_text(p_data, 'adapter');
    if v_adapter is not null and v_adapter not in ('azure', 'selfhost') then raise exception 'adapter must be azure or selfhost (or left out)' using errcode = '22023'; end if;
    -- a self-hosted (vLLM) server is named selfhost-<name>: its platform keys are SELFHOST_<NAME>_API_KEY and SELFHOST_<NAME>_BASE_URL
    if v_adapter = 'selfhost' and p_id !~ '^selfhost-[a-z0-9_-]{1,31}$' then
      raise exception 'a self-hosted provider id starts with selfhost- and has a name after it, for example selfhost-gpu1' using errcode = '22023';
    end if;
    if v_adapter is distinct from 'selfhost' and p_id like 'selfhost-%' then raise exception 'ids that start with selfhost- are for self-hosted providers' using errcode = '22023'; end if;
    insert into public.providers (id, display_name, badge, website, kind, adapter, enabled, sort, notes, updated_by)
    values (p_id, private.pj_text(p_data, 'display_name'),
            coalesce(private.pj_text(p_data, 'badge'), upper(left(regexp_replace(private.pj_text(p_data, 'display_name'), '[^A-Za-z0-9]', '', 'g'), 2))),
            private.pj_text(p_data, 'website'),
            case when v_adapter is null then 'other' else 'built-in' end,   -- kind is never set from outside; a provider served by the azure adapter has gateway code
            v_adapter,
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

create function private.selfhost_route_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.providers p where p.id = new.provider and p.adapter = 'selfhost')
     and exists (select 1 from public.models m where m.id = new.model_id and m.owner_org_id is null) then
    raise exception 'a self-hosted provider can only serve a customer''s own model, not a public one' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function private.selfhost_route_guard() from public, anon, authenticated;
create trigger model_routes_selfhost_private_only before insert or update of provider, model_id on public.model_routes for each row execute function private.selfhost_route_guard();

create function private.selfhost_model_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.owner_org_id is null and old.owner_org_id is not null
     and exists (select 1 from public.model_routes r join public.providers p on p.id = r.provider where r.model_id = new.id and p.adapter = 'selfhost') then
    raise exception 'this model is served by a self-hosted provider, so it can only belong to one customer' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function private.selfhost_model_guard() from public, anon, authenticated;
create trigger models_selfhost_stays_private before update of owner_org_id on public.models for each row execute function private.selfhost_model_guard();

create function private.selfhost_provider_guard() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.adapter = 'selfhost' and old.adapter is distinct from 'selfhost'
     and exists (select 1 from public.model_routes r join public.models m on m.id = r.model_id where r.provider = new.id and m.owner_org_id is null) then
    raise exception 'public models route to this provider, so it cannot become a self-hosted one' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function private.selfhost_provider_guard() from public, anon, authenticated;
create trigger providers_selfhost_private_only before update of adapter on public.providers for each row execute function private.selfhost_provider_guard();
