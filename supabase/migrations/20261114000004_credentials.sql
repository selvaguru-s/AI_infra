-- Module 1.14: credential access modes + BYOK provider credentials (secrets live in Supabase Vault).
--
-- Mode per org / project / key (most specific wins): platform (we pay, our provider accounts),
-- byok (tenant's own keys only), hybrid (their key where they have one, ours otherwise; optional
-- fallback to ours when their key fails).

-- ---------- modes ----------
alter table public.orgs
  add column credential_mode text not null default 'platform' check (credential_mode in ('platform','byok','hybrid')),
  add column byok_fallback_to_platform boolean not null default false;
alter table public.projects
  add column credential_mode text check (credential_mode in ('platform','byok','hybrid')),
  add column byok_fallback_to_platform boolean;                 -- null = inherit
alter table public.api_keys
  add column credential_mode text check (credential_mode in ('platform','byok','hybrid')),
  add column byok_fallback_to_platform boolean;

-- orgs were updatable table-wide (so an admin could even edit their own `plan`): restrict to safe columns
revoke update on public.orgs from authenticated;
grant update (name, credential_mode, byok_fallback_to_platform) on public.orgs to authenticated;
grant select (credential_mode, byok_fallback_to_platform) on public.api_keys to authenticated;
grant update (credential_mode, byok_fallback_to_platform) on public.api_keys to authenticated;

-- key creation / rotation must carry the new settings (a rotated key must not silently change who pays)
drop function public.create_api_key(uuid, uuid, text, text, jsonb);
drop function public.rotate_api_key(uuid, interval);
drop function private.create_api_key(uuid, uuid, text, text, jsonb);
drop function private.rotate_api_key(uuid, interval);

create function private.create_api_key(p_org uuid, p_project uuid, p_name text, p_environment text, p_settings jsonb)
returns table (id uuid, prefix text, secret text)
language plpgsql security definer set search_path = ''
as $$
declare v_secret text; v_id uuid; v_exp timestamptz;
begin
  if (select auth.uid()) is null or not private.has_role(p_org, array['owner','admin','developer']) then
    raise exception 'not allowed to manage API keys in this organization' using errcode = '42501';
  end if;
  if not exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) then
    raise exception 'project does not belong to this organization' using errcode = '42501';
  end if;
  if p_environment not in ('live','test') then raise exception 'environment must be live or test'; end if;
  v_secret := 'gw_' || p_environment || '_' || encode(extensions.gen_random_bytes(24), 'hex');
  v_exp := nullif(p_settings ->> 'expires_at', '')::timestamptz;
  insert into public.api_keys (org_id, project_id, name, environment, prefix, secret_hash,
      monthly_budget_usd, daily_budget_usd, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at, created_by,
      credential_mode, byok_fallback_to_platform)
  values (p_org, p_project, p_name, p_environment, substr(v_secret, 1, 12),
      encode(extensions.digest(v_secret, 'sha256'), 'hex'),
      (p_settings ->> 'monthly_budget_usd')::numeric, (p_settings ->> 'daily_budget_usd')::numeric,
      (p_settings ->> 'rpm')::int, (p_settings ->> 'tpm')::int,
      case when p_settings ? 'allowed_models' then array(select jsonb_array_elements_text(p_settings -> 'allowed_models')) end,
      case when p_settings ? 'ip_allowlist' then array(select jsonb_array_elements_text(p_settings -> 'ip_allowlist')) end,
      coalesce(p_settings -> 'default_tags', '{}'), v_exp, (select auth.uid()),
      nullif(p_settings ->> 'credential_mode', ''), (p_settings ->> 'byok_fallback_to_platform')::boolean)
  returning api_keys.id into v_id;
  return query select v_id, substr(v_secret, 1, 12), v_secret;
end $$;

create function private.rotate_api_key(p_key uuid, p_overlap interval)
returns table (id uuid, prefix text, secret text)
language plpgsql security definer set search_path = ''
as $$
declare k public.api_keys; v_secret text; v_new uuid;
begin
  select * into k from public.api_keys a where a.id = p_key for update;
  if not found or (select auth.uid()) is null
     or not private.has_role(k.org_id, array['owner','admin','developer']) then
    raise exception 'API key not found or not allowed' using errcode = '42501';
  end if;
  if k.revoked_at is not null or k.replaced_by is not null then raise exception 'key already revoked or rotated'; end if;
  if p_overlap < interval '0' or p_overlap > interval '7 days' then raise exception 'overlap must be between 0 and 7 days'; end if;
  v_secret := 'gw_' || k.environment || '_' || encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.api_keys (org_id, project_id, name, environment, prefix, secret_hash, monthly_budget_usd,
      daily_budget_usd, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at, created_by,
      credential_mode, byok_fallback_to_platform)
  values (k.org_id, k.project_id, k.name, k.environment, substr(v_secret, 1, 12),
      encode(extensions.digest(v_secret, 'sha256'), 'hex'), k.monthly_budget_usd, k.daily_budget_usd,
      k.rpm, k.tpm, k.allowed_models, k.ip_allowlist, k.default_tags, k.expires_at, (select auth.uid()),
      k.credential_mode, k.byok_fallback_to_platform)
  returning api_keys.id into v_new;
  update public.api_keys set replaced_by = v_new,
      expires_at = least(coalesce(k.expires_at, 'infinity'::timestamptz), now() + p_overlap)
    where api_keys.id = p_key;
  return query select v_new, substr(v_secret, 1, 12), v_secret;
end $$;

revoke all on function private.create_api_key(uuid, uuid, text, text, jsonb), private.rotate_api_key(uuid, interval) from public, anon;
grant execute on function private.create_api_key(uuid, uuid, text, text, jsonb), private.rotate_api_key(uuid, interval) to authenticated;

create function public.create_api_key(p_org uuid, p_project uuid, p_name text,
    p_environment text default 'live', p_settings jsonb default '{}')
returns table (id uuid, prefix text, secret text)
language sql security invoker set search_path = ''
as $$ select * from private.create_api_key(p_org, p_project, p_name, p_environment, p_settings) $$;
create function public.rotate_api_key(p_key uuid, p_overlap interval default '24 hours')
returns table (id uuid, prefix text, secret text)
language sql security invoker set search_path = ''
as $$ select * from private.rotate_api_key(p_key, p_overlap) $$;
revoke all on function public.create_api_key(uuid, uuid, text, text, jsonb), public.rotate_api_key(uuid, interval) from public, anon;
grant execute on function public.create_api_key(uuid, uuid, text, text, jsonb), public.rotate_api_key(uuid, interval) to authenticated;

-- ---------- BYOK provider credentials ----------
create table public.provider_credentials (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  provider text not null check (provider in ('openai','anthropic','google','deepseek','azure-openai')),
  label text check (length(label) <= 120),
  secret_id uuid,                      -- the secret lives in vault.secrets; null once revoked (the secret is deleted)
  key_hint text not null,              -- last 4 characters, for humans ("…ab12"); never the key
  base_url text,                       -- Azure endpoint only
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  validated_at timestamptz,            -- set by the gateway after it checked the key with the provider
  revoked_at timestamptz,
  check (revoked_at is not null or secret_id is not null)
);
create unique index provider_credentials_active_key on public.provider_credentials (org_id, provider) where revoked_at is null;
create index provider_credentials_org_idx on public.provider_credentials (org_id);

alter table public.provider_credentials enable row level security;
alter table public.provider_credentials force row level security;
revoke all on public.provider_credentials from anon, authenticated;
-- admins see metadata, never secret_id; nobody writes directly (only the functions below)
grant select (id, org_id, provider, label, key_hint, base_url, created_by, created_at, validated_at, revoked_at)
  on public.provider_credentials to authenticated;
create policy provider_credentials_select on public.provider_credentials for select to authenticated
  using (private.has_role(org_id, array['owner','admin']));

-- org deletion (cascade) or row deletion must not leave secrets behind in Vault
create function private.purge_credential_secret() returns trigger
language plpgsql security definer set search_path = ''
as $$ begin
  if old.secret_id is not null then delete from vault.secrets where id = old.secret_id; end if;
  return old;
end $$;
revoke all on function private.purge_credential_secret() from public, anon, authenticated;
create trigger provider_credentials_purge after delete on public.provider_credentials
  for each row execute function private.purge_credential_secret();
create trigger provider_credentials_audit after insert or update or delete on public.provider_credentials
  for each row execute function private.audit_row();       -- records who/what/when, never the secret

grant usage on schema private to service_role;

create function private.can_manage_provider_credentials(p_org uuid) returns boolean
language sql stable security definer set search_path = ''
as $$ select (select auth.uid()) is not null and private.has_role(p_org, array['owner','admin']) $$;

create function private.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text)
returns table (id uuid, provider text, key_hint text, base_url text)
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid := gen_random_uuid(); v_secret uuid; v_old uuid[];
begin
  if not private.can_manage_provider_credentials(p_org) then
    raise exception 'not allowed to manage provider credentials in this organization' using errcode = '42501';
  end if;
  if p_provider not in ('openai','anthropic','google','deepseek','azure-openai') then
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

create function private.revoke_provider_credential(p_id uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_org uuid; v_secret uuid;
begin
  select c.org_id, c.secret_id into v_org, v_secret from public.provider_credentials c where c.id = p_id;
  if v_org is null or not private.can_manage_provider_credentials(v_org) then
    raise exception 'credential not found or not allowed' using errcode = '42501';
  end if;
  update public.provider_credentials set revoked_at = coalesce(revoked_at, now()), secret_id = null where id = p_id;
  if v_secret is not null then delete from vault.secrets where vault.secrets.id = v_secret; end if;
end $$;

-- service_role only: the gateway reads the decrypted key at request time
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

create function private.mark_provider_credential_validated(p_id uuid) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if coalesce((select auth.jwt() ->> 'role'), '') <> 'service_role' then
    raise exception 'service role only' using errcode = '42501';
  end if;
  update public.provider_credentials set validated_at = now() where id = p_id and revoked_at is null;
end $$;

revoke all on function private.can_manage_provider_credentials(uuid), private.create_provider_credential(uuid, text, text, text, text),
  private.revoke_provider_credential(uuid), private.get_provider_credentials(uuid, text), private.mark_provider_credential_validated(uuid)
  from public, anon;
grant execute on function private.can_manage_provider_credentials(uuid), private.create_provider_credential(uuid, text, text, text, text),
  private.revoke_provider_credential(uuid) to authenticated;
grant execute on function private.get_provider_credentials(uuid, text), private.mark_provider_credential_validated(uuid) to service_role;

create function public.can_manage_provider_credentials(p_org uuid) returns boolean
language sql security invoker set search_path = '' as $$ select private.can_manage_provider_credentials(p_org) $$;
create function public.create_provider_credential(p_org uuid, p_provider text, p_label text, p_secret text, p_base_url text default null)
returns table (id uuid, provider text, key_hint text, base_url text)
language sql security invoker set search_path = ''
as $$ select * from private.create_provider_credential(p_org, p_provider, p_label, p_secret, p_base_url) $$;
create function public.revoke_provider_credential(p_id uuid) returns void
language sql security invoker set search_path = '' as $$ select private.revoke_provider_credential(p_id) $$;
create function public.get_provider_credentials(p_org uuid, p_provider text)
returns table (id uuid, provider text, secret text, base_url text)
language sql security invoker set search_path = '' as $$ select * from private.get_provider_credentials(p_org, p_provider) $$;
create function public.mark_provider_credential_validated(p_id uuid) returns void
language sql security invoker set search_path = '' as $$ select private.mark_provider_credential_validated(p_id) $$;

revoke all on function public.can_manage_provider_credentials(uuid), public.create_provider_credential(uuid, text, text, text, text),
  public.revoke_provider_credential(uuid), public.get_provider_credentials(uuid, text), public.mark_provider_credential_validated(uuid)
  from public, anon;
grant execute on function public.can_manage_provider_credentials(uuid), public.create_provider_credential(uuid, text, text, text, text),
  public.revoke_provider_credential(uuid) to authenticated;
grant execute on function public.get_provider_credentials(uuid, text), public.mark_provider_credential_validated(uuid) to service_role;
