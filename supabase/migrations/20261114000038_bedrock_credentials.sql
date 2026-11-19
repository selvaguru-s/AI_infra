-- Module 1.21c: Amazon Bedrock as a provider. A tenant's own Bedrock key (a Bedrock API key = bearer token) needs a REGION: the gateway builds
-- https://bedrock-runtime.<region>.amazonaws.com from it, so a tenant never supplies a URL (no SSRF surface).
--   * provider_credentials.region (null for every other provider), validated by a regex that only allows AWS region names
--   * 'bedrock' added to the provider list (table CHECK and create function)
--   * create_provider_credential takes p_region (default null); get_provider_credentials returns the region

alter table public.provider_credentials
  add column region text check (region is null or region ~ '^[a-z]{2,3}(-[a-z]+)+-[0-9]{1,2}$');

alter table public.provider_credentials drop constraint provider_credentials_provider_check;
alter table public.provider_credentials add constraint provider_credentials_provider_check
  check (provider in ('openai','anthropic','google','deepseek','azure-openai','bedrock'));
alter table public.provider_credentials add constraint provider_credentials_region_only_bedrock
  check (region is null or provider = 'bedrock');
alter table public.provider_credentials add constraint provider_credentials_bedrock_needs_region
  check (provider <> 'bedrock' or region is not null or revoked_at is not null);

grant select (region) on public.provider_credentials to authenticated;

-- ---------- functions: replace (the signature and the returned columns change)
drop function public.create_provider_credential(uuid, text, text, text, text);
drop function private.create_provider_credential(uuid, text, text, text, text);
drop function public.get_provider_credentials(uuid, text);
drop function private.get_provider_credentials(uuid, text);

create function private.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text, p_region text default null)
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
    if p_base_url is null or p_base_url !~ '^https://[a-z0-9-]+\.(openai|cognitiveservices)\.azure\.com/?$' then
      raise exception 'azure-openai needs base_url like https://<resource>.openai.azure.com' using errcode = '22023';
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

-- service_role only: the gateway reads the decrypted key at request time
create function private.get_provider_credentials(p_org uuid, p_provider text)
returns table (id uuid, provider text, secret text, base_url text, region text)
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce((select auth.jwt() ->> 'role'), '') <> 'service_role' then
    raise exception 'service role only' using errcode = '42501';
  end if;
  return query select c.id, c.provider, s.decrypted_secret, c.base_url, c.region
    from public.provider_credentials c join vault.decrypted_secrets s on s.id = c.secret_id
    where c.org_id = p_org and c.provider = p_provider and c.revoked_at is null;
end $$;

revoke all on function private.create_provider_credential(uuid, text, text, text, text, text), private.get_provider_credentials(uuid, text) from public, anon;
grant execute on function private.create_provider_credential(uuid, text, text, text, text, text) to authenticated;
grant execute on function private.get_provider_credentials(uuid, text) to service_role;

create function public.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text default null, p_region text default null)
returns table (id uuid, provider text, key_hint text, base_url text, region text)
language sql security invoker set search_path = ''
as $$ select * from private.create_provider_credential(p_org, p_provider, p_label, p_secret, p_base_url, p_region) $$;
create function public.get_provider_credentials(p_org uuid, p_provider text)
returns table (id uuid, provider text, secret text, base_url text, region text)
language sql security invoker set search_path = '' as $$ select * from private.get_provider_credentials(p_org, p_provider) $$;

revoke all on function public.create_provider_credential(uuid, text, text, text, text, text), public.get_provider_credentials(uuid, text) from public, anon;
grant execute on function public.create_provider_credential(uuid, text, text, text, text, text) to authenticated;
grant execute on function public.get_provider_credentials(uuid, text) to service_role;
