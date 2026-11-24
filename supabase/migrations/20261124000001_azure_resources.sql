-- Module A1: several Azure resources as separate providers (our own fail-safe across regions and resources).
--   * providers.adapter: which gateway adapter calls a provider. 'azure' = Azure OpenAI / Azure AI Foundry wire format. The old
--     providers.kind ('built-in' / 'other') keeps its meaning ("the gateway has code for it"); an adapter row is always 'built-in'.
--   * platform_save_provider accepts adapter = 'azure' when it CREATES a provider (azure-swedencentral, azure-eastus2 ...); it can't be changed later.
--   * tenant Azure endpoints may also be Azure AI Foundry hosts: https://<resource>.services.ai.azure.com
--     (create_provider_credential, the version from 20261114000038 with only the host rule and its message changed).
-- A tenant still stores ONE Azure credential under provider 'azure-openai'; the gateway uses it for every azure-adapter route (BYOK by adapter).

alter table public.providers
  add column adapter text check (adapter is null or adapter in ('azure'));
update public.providers set adapter = 'azure' where id = 'azure-openai';
alter table public.providers add constraint providers_adapter_is_built_in check (adapter is null or kind = 'built-in');

-- ---------- operators can create an Azure resource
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
    if v_adapter is not null and v_adapter <> 'azure' then raise exception 'adapter must be azure (or left out)' using errcode = '22023'; end if;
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

-- ---------- tenant endpoint: *.openai.azure.com, *.cognitiveservices.azure.com and Foundry *.services.ai.azure.com
create or replace function private.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text, p_region text default null)
returns table (id uuid, provider text, key_hint text, base_url text, region text)
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid := gen_random_uuid(); v_secret uuid; v_old uuid[];
begin
  if not private.can_manage_provider_credentials(p_org) then
    raise exception 'not allowed to manage provider credentials in this organization' using errcode = '42501';
  end if;
  if p_provider not in ('openai','anthropic','google','deepseek','azure-openai','bedrock') then
    raise exception 'unsupported provider %', p_provider using errcode = '22023';
  end if;
  if p_secret is null or length(p_secret) not between 8 and 512 or p_secret ~ '\s' then
    raise exception 'the API key must be 8-512 characters without whitespace' using errcode = '22023';
  end if;
  if p_provider = 'azure-openai' then
    if p_base_url is null or p_base_url !~ '^https://[a-z0-9-]+\.(openai|cognitiveservices|services\.ai)\.azure\.com/?$' then
      raise exception 'azure-openai needs base_url like https://<resource>.openai.azure.com or https://<resource>.services.ai.azure.com' using errcode = '22023';
    end if;
  elsif p_base_url is not null then
    raise exception 'base_url is only supported for azure-openai' using errcode = '22023';
  end if;
  if p_provider = 'bedrock' then
    if p_region is null or p_region !~ '^[a-z]{2,3}(-[a-z]+)+-[0-9]{1,2}$' then
      raise exception 'bedrock needs a region like us-east-1' using errcode = '22023';
    end if;
  elsif p_region is not null then
    raise exception 'region is only supported for bedrock' using errcode = '22023';
  end if;

  -- one active key per (org, provider): the previous one is revoked AND its secret deleted
  -- (read the old secret ids BEFORE the update: RETURNING would hand back the already-nulled value)
  select array_agg(c.secret_id) into v_old from public.provider_credentials c
    where c.org_id = p_org and c.provider = p_provider and c.revoked_at is null;
  update public.provider_credentials c set revoked_at = now(), secret_id = null
    where c.org_id = p_org and c.provider = p_provider and c.revoked_at is null;
  if v_old is not null then delete from vault.secrets where vault.secrets.id = any (v_old); end if;

  v_secret := vault.create_secret(p_secret, 'byok-' || v_id::text, 'BYOK ' || p_provider || ' key');
  insert into public.provider_credentials (id, org_id, provider, label, secret_id, key_hint, base_url, region, created_by)
  values (v_id, p_org, p_provider, p_label, v_secret, '…' || right(p_secret, 4), p_base_url, p_region, (select auth.uid()));
  return query select v_id, p_provider, '…' || right(p_secret, 4), p_base_url, p_region;
end $$;
