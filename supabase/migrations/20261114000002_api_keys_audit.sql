-- Module 1.3: api_keys + audit_log.
-- Secrets: shown once, only a SHA-256 hash is stored. Users never INSERT keys directly;
-- they call public.create_api_key / rotate_api_key / revoke_api_key (thin invoker wrappers over
-- SECURITY DEFINER code in the non-exposed `private` schema, which re-checks roles itself).

alter table public.projects add constraint projects_org_id_id_key unique (org_id, id);

create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  project_id uuid not null,
  name text not null check (length(name) between 1 and 120),
  environment text not null default 'live' check (environment in ('live','test')),
  prefix text not null,                      -- visible part, e.g. gw_live_ab12
  secret_hash text not null unique check (secret_hash ~ '^[0-9a-f]{64}$'),
  monthly_budget_usd numeric(12,2) check (monthly_budget_usd >= 0),
  daily_budget_usd numeric(12,2) check (daily_budget_usd >= 0),
  rpm int check (rpm > 0),
  tpm int check (tpm > 0),
  allowed_models text[],
  ip_allowlist text[],
  default_tags jsonb not null default '{}',
  expires_at timestamptz,
  revoked_at timestamptz,
  replaced_by uuid references public.api_keys(id),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  foreign key (org_id, project_id) references public.projects (org_id, id) on delete cascade
);
create index api_keys_org_id_idx on public.api_keys (org_id);
create index api_keys_project_id_idx on public.api_keys (project_id);

create table public.audit_log (
  id bigint generated always as identity primary key,
  org_id uuid not null,            -- no FK on purpose: rows must be insertable while an org is being deleted
  actor uuid,                      -- null = system
  action text not null,
  target_type text not null,
  target_id text,
  metadata jsonb not null default '{}',
  ts timestamptz not null default now()
);
create index audit_log_org_ts_idx on public.audit_log (org_id, ts desc);

alter table public.api_keys enable row level security;
alter table public.api_keys force row level security;
alter table public.audit_log enable row level security;
alter table public.audit_log force row level security;

revoke all on public.api_keys, public.audit_log from anon, authenticated;
-- members can read key metadata but never secret_hash; they can edit settings but not scope, secret or revoked_at
grant select (id, org_id, project_id, name, environment, prefix, monthly_budget_usd, daily_budget_usd, rpm, tpm,
              allowed_models, ip_allowlist, default_tags, expires_at, revoked_at, replaced_by, created_by, created_at, last_used_at)
  on public.api_keys to authenticated;
grant update (name, monthly_budget_usd, daily_budget_usd, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at)
  on public.api_keys to authenticated;
grant select on public.audit_log to authenticated;

create policy api_keys_select on public.api_keys for select to authenticated
  using (private.has_role(org_id, array['owner','admin','developer']));
create policy api_keys_update on public.api_keys for update to authenticated
  using (private.has_role(org_id, array['owner','admin','developer']) and revoked_at is null)
  with check (private.has_role(org_id, array['owner','admin','developer']) and revoked_at is null);
create policy audit_log_select on public.audit_log for select to authenticated
  using (private.has_role(org_id, array['owner','admin']));

-- audit_log is append-only, even for privileged roles
create function private.audit_log_immutable() returns trigger language plpgsql as $$
begin raise exception 'audit_log is append-only'; end $$;
create trigger audit_log_no_change before update or delete on public.audit_log
  for each row execute function private.audit_log_immutable();

-- ---------- audit triggers ----------
create function private.audit_api_key() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare v_action text; v_changed text[];
begin
  if tg_op = 'INSERT' then
    v_action := 'api_key.create';
  else
    select coalesce(array_agg(k order by k), '{}') into v_changed
      from jsonb_object_keys(to_jsonb(new)) k
      where k <> 'last_used_at' and to_jsonb(new) -> k is distinct from to_jsonb(old) -> k;
    if cardinality(v_changed) = 0 then return new; end if;   -- usage stamping only
    v_action := case
      when old.revoked_at is null and new.revoked_at is not null then 'api_key.revoke'
      when old.replaced_by is null and new.replaced_by is not null then 'api_key.rotate'
      else 'api_key.update' end;
  end if;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (new.org_id, (select auth.uid()), v_action, 'api_key', new.id::text,
          jsonb_build_object('prefix', new.prefix, 'name', new.name)
          || case when tg_op = 'UPDATE' then jsonb_build_object('columns_changed', v_changed) else '{}' end);
  return new;
end $$;
revoke all on function private.audit_api_key() from public, anon, authenticated;
create trigger api_keys_audit after insert or update on public.api_keys
  for each row execute function private.audit_api_key();

create function private.audit_row() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare r jsonb := to_jsonb(case when tg_op = 'DELETE' then old else new end);
begin
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values ((case when tg_table_name = 'orgs' then r ->> 'id' else r ->> 'org_id' end)::uuid,
          (select auth.uid()), tg_table_name || '.' || lower(tg_op), tg_table_name,
          coalesce(r ->> 'id', r ->> 'user_id'),
          case when tg_table_name = 'org_members' then jsonb_build_object('role', r ->> 'role') else '{}' end);
  return null;
end $$;
revoke all on function private.audit_row() from public, anon, authenticated;
create trigger projects_audit after insert or update or delete on public.projects
  for each row execute function private.audit_row();
create trigger org_members_audit after insert or update or delete on public.org_members
  for each row execute function private.audit_row();

-- ---------- key management (definer impl in private, invoker wrappers in public) ----------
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
      monthly_budget_usd, daily_budget_usd, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at, created_by)
  values (p_org, p_project, p_name, p_environment, substr(v_secret, 1, 12),
      encode(extensions.digest(v_secret, 'sha256'), 'hex'),
      (p_settings ->> 'monthly_budget_usd')::numeric, (p_settings ->> 'daily_budget_usd')::numeric,
      (p_settings ->> 'rpm')::int, (p_settings ->> 'tpm')::int,
      case when p_settings ? 'allowed_models' then array(select jsonb_array_elements_text(p_settings -> 'allowed_models')) end,
      case when p_settings ? 'ip_allowlist' then array(select jsonb_array_elements_text(p_settings -> 'ip_allowlist')) end,
      coalesce(p_settings -> 'default_tags', '{}'), v_exp, (select auth.uid()))
  returning api_keys.id into v_id;
  return query select v_id, substr(v_secret, 1, 12), v_secret;
end $$;

create function private.rotate_api_key(p_key uuid, p_overlap interval)
returns table (id uuid, prefix text, secret text)
language plpgsql security definer set search_path = ''
as $$
declare k public.api_keys; v_secret text; v_new uuid; v_old_exp timestamptz;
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
      daily_budget_usd, rpm, tpm, allowed_models, ip_allowlist, default_tags, expires_at, created_by)
  values (k.org_id, k.project_id, k.name, k.environment, substr(v_secret, 1, 12),
      encode(extensions.digest(v_secret, 'sha256'), 'hex'), k.monthly_budget_usd, k.daily_budget_usd,
      k.rpm, k.tpm, k.allowed_models, k.ip_allowlist, k.default_tags, k.expires_at, (select auth.uid()))
  returning api_keys.id into v_new;
  -- old key keeps working for the overlap window, then expires (never extends an earlier expiry)
  update public.api_keys set replaced_by = v_new,
      expires_at = least(coalesce(k.expires_at, 'infinity'::timestamptz), now() + p_overlap)
    where api_keys.id = p_key;
  return query select v_new, substr(v_secret, 1, 12), v_secret;
end $$;

create function private.revoke_api_key(p_key uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_org uuid;
begin
  select a.org_id into v_org from public.api_keys a where a.id = p_key;
  if v_org is null or (select auth.uid()) is null
     or not private.has_role(v_org, array['owner','admin','developer']) then
    raise exception 'API key not found or not allowed' using errcode = '42501';
  end if;
  update public.api_keys set revoked_at = now() where id = p_key and revoked_at is null;
end $$;

revoke all on function private.create_api_key(uuid, uuid, text, text, jsonb),
                       private.rotate_api_key(uuid, interval), private.revoke_api_key(uuid) from public, anon;
grant execute on function private.create_api_key(uuid, uuid, text, text, jsonb),
                          private.rotate_api_key(uuid, interval), private.revoke_api_key(uuid) to authenticated;

create function public.create_api_key(p_org uuid, p_project uuid, p_name text,
    p_environment text default 'live', p_settings jsonb default '{}')
returns table (id uuid, prefix text, secret text)
language sql security invoker set search_path = ''
as $$ select * from private.create_api_key(p_org, p_project, p_name, p_environment, p_settings) $$;
create function public.rotate_api_key(p_key uuid, p_overlap interval default '24 hours')
returns table (id uuid, prefix text, secret text)
language sql security invoker set search_path = ''
as $$ select * from private.rotate_api_key(p_key, p_overlap) $$;
create function public.revoke_api_key(p_key uuid) returns void
language sql security invoker set search_path = ''
as $$ select private.revoke_api_key(p_key) $$;
revoke all on function public.create_api_key(uuid, uuid, text, text, jsonb),
                       public.rotate_api_key(uuid, interval), public.revoke_api_key(uuid) from public, anon;
grant execute on function public.create_api_key(uuid, uuid, text, text, jsonb),
                          public.rotate_api_key(uuid, interval), public.revoke_api_key(uuid) to authenticated;
