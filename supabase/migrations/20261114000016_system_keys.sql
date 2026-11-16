-- Module 3.1a: system keys. The playground's derived per-project key (migration 13) is generalised so the eval worker (3.9)
-- and quality monitors (3.10) can send traffic through the normal gateway path too. Each purpose has its own key per
-- project; the secret is derived by the gateway (HMAC of the project id, per purpose), never stored; only its hash is.
--
-- api_keys.system_purpose marks these keys. Members can read it but never write it (not in the column-level update grant),
-- so the gateway's request-log "source" label (app / playground / eval / monitor) cannot be faked with default_tags.

alter table public.api_keys add column system_purpose text
  check (system_purpose in ('playground', 'eval', 'monitor'));
grant select (system_purpose) on public.api_keys to authenticated;

-- one system key per project and purpose
create unique index api_keys_system_purpose_uq on public.api_keys (project_id, system_purpose) where system_purpose is not null;

-- existing Playground keys (created by playground_ensure_key) become system keys
update public.api_keys set system_purpose = 'playground'
 where name = 'Playground' and environment = 'test' and default_tags = '{"source":"playground"}'::jsonb
   and system_purpose is null;

-- service role only: make sure the project's system key for p_purpose exists and is active. Returns its id.
create function public.system_key_ensure(p_org uuid, p_project uuid, p_purpose text, p_hash text, p_prefix text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid;
begin
  if p_purpose is null or p_purpose not in ('playground', 'eval', 'monitor') then
    raise exception 'unknown system key purpose: %', p_purpose using errcode = '22023';
  end if;
  if not exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) then
    raise exception 'project does not belong to org' using errcode = '22023';
  end if;
  -- the project already has this system key: re-activate it (a user may have revoked it) and, if the derivation changed
  -- (the service key was rotated), move it to the new hash; the old secret stops working
  update public.api_keys k set secret_hash = p_hash, prefix = p_prefix, revoked_at = null, expires_at = null
   where k.project_id = p_project and k.system_purpose = p_purpose
  returning k.id into v_id;
  if v_id is null then
    insert into public.api_keys (org_id, project_id, name, environment, prefix, secret_hash, default_tags, system_purpose)
    values (p_org, p_project, initcap(p_purpose), 'test', p_prefix, p_hash, jsonb_build_object('source', p_purpose), p_purpose)
    -- a pre-3.1a Playground row the backfill above did not recognise: adopt it
    on conflict (secret_hash) do update set revoked_at = null, expires_at = null, system_purpose = excluded.system_purpose
    returning id into v_id;
  end if;
  return v_id;
end $$;
revoke all on function public.system_key_ensure(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.system_key_ensure(uuid, uuid, text, text, text) to service_role;

-- the old name keeps working (same behaviour as before, now a system key)
create or replace function public.playground_ensure_key(p_org uuid, p_project uuid, p_hash text, p_prefix text) returns uuid
language sql security invoker set search_path = ''
as $$ select public.system_key_ensure(p_org, p_project, 'playground', p_hash, p_prefix) $$;
revoke all on function public.playground_ensure_key(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.playground_ensure_key(uuid, uuid, text, text) to service_role;
