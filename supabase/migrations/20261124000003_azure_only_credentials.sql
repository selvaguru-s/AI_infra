-- Azure-only pivot, module Z5b (plan: docs/plans/2026-11-22-azure-only.md).
--   * Active credentials of the removed providers are revoked and their Vault secrets deleted (same as a revoke).
--   * provider_credentials.provider must now be a row of public.providers that has adapter = 'azure': a foreign key plus a trigger
--     (a CHECK cannot read another table).
--   * The region column (Bedrock only) and its constraints are dropped.
--   * create_provider_credential / get_provider_credentials lose their region parameter and column (following migration 38 and A1).

-- 1. revoke what is left of the removed providers
do $$
declare v_old uuid[];
begin
  select array_agg(c.secret_id) into v_old from public.provider_credentials c
    where c.revoked_at is null and c.provider not in (select p.id from public.providers p where p.adapter = 'azure');
  update public.provider_credentials c set revoked_at = now(), secret_id = null
    where c.revoked_at is null and c.provider not in (select p.id from public.providers p where p.adapter = 'azure');
  if v_old is not null then delete from vault.secrets where vault.secrets.id = any (v_old); end if;
end $$;

-- 2. region goes away
alter table public.provider_credentials drop constraint provider_credentials_bedrock_needs_region;
alter table public.provider_credentials drop constraint provider_credentials_region_check;
alter table public.provider_credentials drop constraint provider_credentials_region_only_bedrock;
alter table public.provider_credentials drop column region;

-- 3. only Azure providers. Old (revoked) rows may name a removed provider, so the foreign key is on providers and the Azure rule is a trigger
--    that looks at new or changed ACTIVE rows only.
alter table public.provider_credentials drop constraint provider_credentials_provider_check;
alter table public.provider_credentials add constraint provider_credentials_provider_fkey foreign key (provider) references public.providers (id);

create or replace function private.require_azure_credential() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.revoked_at is null and not exists (select 1 from public.providers p where p.id = new.provider and p.adapter = 'azure') then
    raise exception 'provider credentials are only supported for Azure providers' using errcode = '22023';
  end if;
  return new;
end $$;
create trigger provider_credentials_azure_only before insert or update of provider, revoked_at on public.provider_credentials
  for each row execute function private.require_azure_credential();

-- 4. functions without p_region
drop function public.create_provider_credential(uuid, text, text, text, text, text);
drop function private.create_provider_credential(uuid, text, text, text, text, text);
drop function public.get_provider_credentials(uuid, text);
drop function private.get_provider_credentials(uuid, text);

create function private.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text)
returns table (id uuid, provider text, key_hint text, base_url text)
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid := gen_random_uuid(); v_secret uuid; v_old uuid[];
begin
  if not private.can_manage_provider_credentials(p_org) then
    raise exception 'not allowed to manage provider credentials in this organization' using errcode = '42501';
  end if;
  if not exists (select 1 from public.providers p where p.id = p_provider and p.adapter = 'azure') then
    raise exception 'unsupported provider %', p_provider using errcode = '22023';
  end if;
  if p_secret is null or length(p_secret) not between 8 and 512 or p_secret ~ '\s' then
    raise exception 'the API key must be 8-512 characters without whitespace' using errcode = '22023';
  end if;
  if p_base_url is null or p_base_url !~ '^https://[a-z0-9-]+\.(openai|cognitiveservices|services\.ai)\.azure\.com/?$' then
    raise exception 'an Azure key needs base_url like https://<resource>.openai.azure.com or https://<resource>.services.ai.azure.com' using errcode = '22023';
  end if;

  -- one active key per (org, provider): the previous one is revoked AND its secret deleted
  -- (read the old secret ids BEFORE the update: RETURNING would hand back the already-nulled value)
  select array_agg(c.secret_id) into v_old from public.provider_credentials c
    where c.org_id = p_org and c.provider = p_provider and c.revoked_at is null;
  update public.provider_credentials c set revoked_at = now(), secret_id = null
    where c.org_id = p_org and c.provider = p_provider and c.revoked_at is null;
  if v_old is not null then delete from vault.secrets where vault.secrets.id = any (v_old); end if;

  v_secret := vault.create_secret(p_secret, 'byok-' || v_id::text, 'BYOK ' || p_provider || ' key');
  insert into public.provider_credentials (id, org_id, provider, label, secret_id, key_hint, base_url, created_by)
  values (v_id, p_org, p_provider, p_label, v_secret, '…' || right(p_secret, 4), p_base_url, (select auth.uid()));
  return query select v_id, p_provider, '…' || right(p_secret, 4), p_base_url;
end $$;
revoke all on function private.create_provider_credential(uuid, text, text, text, text) from public, anon;
grant execute on function private.create_provider_credential(uuid, text, text, text, text) to authenticated;

create function public.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text default null)
returns table (id uuid, provider text, key_hint text, base_url text)
language sql set search_path = ''
as $$ select * from private.create_provider_credential(p_org, p_provider, p_label, p_secret, p_base_url) $$;
revoke all on function public.create_provider_credential(uuid, text, text, text, text) from public, anon;
grant execute on function public.create_provider_credential(uuid, text, text, text, text) to authenticated, service_role;

create function private.get_provider_credentials(p_org uuid, p_provider text)
returns table (id uuid, provider text, secret text, base_url text)
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce((select auth.jwt() ->> 'role'), '') <> 'service_role' then
    raise exception 'service role only' using errcode = '42501';
  end if;
  return query select c.id, c.provider, s.decrypted_secret, c.base_url
    from public.provider_credentials c join vault.decrypted_secrets s on s.id = c.secret_id
    where c.org_id = p_org and c.provider = p_provider and c.revoked_at is null;
end $$;
revoke all on function private.get_provider_credentials(uuid, text) from public, anon, authenticated;
grant execute on function private.get_provider_credentials(uuid, text) to service_role;

create function public.get_provider_credentials(p_org uuid, p_provider text)
returns table (id uuid, provider text, secret text, base_url text)
language sql set search_path = ''
as $$ select * from private.get_provider_credentials(p_org, p_provider) $$;
revoke all on function public.get_provider_credentials(uuid, text) from public, anon;
grant execute on function public.get_provider_credentials(uuid, text) to authenticated, service_role;
