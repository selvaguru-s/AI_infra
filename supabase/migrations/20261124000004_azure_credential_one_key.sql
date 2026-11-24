-- Z5b follow-up: migration 20261124000003 let any Azure resource name a customer key; A1's rule is that a customer key is stored once,
-- under azure-openai, and serves every Azure route (BYOK by adapter). Restore that rule in the function. The table trigger stays generic.
create or replace function private.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text)
returns table (id uuid, provider text, key_hint text, base_url text)
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid := gen_random_uuid(); v_secret uuid; v_old uuid[];
begin
  if not private.can_manage_provider_credentials(p_org) then
    raise exception 'not allowed to manage provider credentials in this organization' using errcode = '42501';
  end if;
  -- a customer's Azure key is stored once, under azure-openai, and serves every Azure resource (BYOK by adapter, A1)
  if p_provider <> 'azure-openai' then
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
