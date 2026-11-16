-- Module 3.3a: model selection configuration (spec "Model selection logic"): agent profiles, override rules, and default
-- models per org and project. The gateway reads them with the API key (module 3.3c applies them; 3.3d is the UI).
--
-- Who may change what:
--   agents (model_profiles) and rules (model_rules): owners, admins and developers; analysts read
--   org default model (orgs.default_model) and project defaults (projects.routing_settings): owners and admins, like
--   the other org/project settings
--   which agent an API key uses (api_keys.profile_id): whoever may manage keys (owners, admins, developers)
-- Every reference (a profile's project, a rule's scope, a key's profile) must stay inside the same org.

-- model names as the catalog writes them, plus '*' wildcards in rule patterns
create function private.valid_model_name(p text, p_wildcard boolean default false) returns boolean language sql immutable set search_path = ''
as $$ select p is not null and length(p) between 1 and 200 and p ~ (case when p_wildcard then '^[a-z0-9@*._:/-]+$' else '^[a-z0-9@._:/-]+$' end) $$;

-- ---------------------------------------------------------------- agents
create table public.model_profiles (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  project_id  uuid references public.projects(id) on delete cascade, -- null = usable by every project of the org
  name        text not null check (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),   -- matched by X-Agent and "@name"
  description text check (length(description) <= 500),
  mode        text not null default 'default' check (mode in ('default', 'specific', 'auto')),
  fixed_model text check (fixed_model is null or private.valid_model_name(fixed_model)),
  goal        text not null default 'balanced' check (goal in ('cost', 'balanced', 'quality', 'speed')),
  -- auto-mode limits: {"max_input_price": n, "max_output_price": n (USD per 1M tokens), "max_latency_ms": n, "allowed_models": [..]}
  limits      jsonb not null default '{}' check (jsonb_typeof(limits) = 'object' and pg_column_size(limits) <= 4096),
  fallbacks   text[] not null default '{}' check (cardinality(fallbacks) <= 5),
  locked      boolean not null default false, -- ignore the model written in the caller's code
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (org_id, name),
  check (mode <> 'specific' or fixed_model is not null)
);
create index model_profiles_project on public.model_profiles (project_id);

-- ---------------------------------------------------------------- rules
create table public.model_rules (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  scope       text not null check (scope in ('org', 'project', 'agent', 'key')),
  scope_id    uuid, -- null for org scope; else the project / model_profiles / api_keys id (same org, checked below)
  pattern     text not null check (private.valid_model_name(pattern, true)), -- requested model, '*' = any characters
  action      text not null check (action in ('model', 'default', 'auto')),
  target      text check (target is null or private.valid_model_name(target)),
  goal        text check (goal in ('cost', 'balanced', 'quality', 'speed')),
  priority    int not null default 100 check (priority between 0 and 10000), -- lower runs first within a scope
  enabled     boolean not null default true,
  note        text check (length(note) <= 500),
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check ((scope = 'org') = (scope_id is null)),
  check (action <> 'model' or target is not null)
);
create index model_rules_org on public.model_rules (org_id, scope, priority);

-- ---------------------------------------------------------------- defaults
alter table public.orgs add column default_model text check (default_model is null or private.valid_model_name(default_model));
grant update (default_model) on public.orgs to authenticated; -- the orgs_update policy limits it to owners and admins
-- projects.routing_settings (exists since module 1.1): {"default_model": "gpt-5-mini", "unknown_to_default": false}
create function private.valid_routing_settings(s jsonb) returns boolean language sql immutable set search_path = '' as $$
  select jsonb_typeof(s) = 'object'
     and (select bool_and(k in ('default_model', 'unknown_to_default')) from jsonb_object_keys(s) k) is not false
     and (not s ? 'default_model' or (jsonb_typeof(s -> 'default_model') = 'string' and private.valid_model_name(s ->> 'default_model'))
          or jsonb_typeof(s -> 'default_model') = 'null')
     and (not s ? 'unknown_to_default' or jsonb_typeof(s -> 'unknown_to_default') = 'boolean')
$$;
update public.projects set routing_settings = '{}' where not private.valid_routing_settings(routing_settings);
alter table public.projects add constraint projects_routing_settings_check check (private.valid_routing_settings(routing_settings));

-- which agent a key belongs to (spec: "its API key (recommended, zero code change)")
alter table public.api_keys add column profile_id uuid references public.model_profiles(id) on delete set null;
grant select (profile_id) on public.api_keys to authenticated;
grant update (profile_id) on public.api_keys to authenticated; -- api_keys_update policy: owners, admins, developers

-- ---------------------------------------------------------------- same-org guards
create function private.selection_same_org() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'model_profiles' then
    if new.project_id is not null and not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
      raise exception 'project belongs to another organization' using errcode = '23514';
    end if;
  elsif tg_table_name = 'model_rules' then
    if (new.scope = 'project' and not exists (select 1 from public.projects p where p.id = new.scope_id and p.org_id = new.org_id))
       or (new.scope = 'agent' and not exists (select 1 from public.model_profiles m where m.id = new.scope_id and m.org_id = new.org_id))
       or (new.scope = 'key' and not exists (select 1 from public.api_keys k where k.id = new.scope_id and k.org_id = new.org_id)) then
      raise exception 'rule scope belongs to another organization' using errcode = '23514';
    end if;
  elsif tg_table_name = 'api_keys' then
    if new.profile_id is not null and not exists (select 1 from public.model_profiles m where m.id = new.profile_id and m.org_id = new.org_id
                                                    and (m.project_id is null or m.project_id = new.project_id)) then
      raise exception 'agent belongs to another organization or project' using errcode = '23514';
    end if;
  end if;
  if tg_table_name <> 'api_keys' then
    new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function private.selection_same_org() from public, anon, authenticated;
create trigger model_profiles_same_org before insert or update on public.model_profiles for each row execute function private.selection_same_org();
create trigger model_rules_same_org before insert or update on public.model_rules for each row execute function private.selection_same_org();
create trigger api_keys_profile_same_org before insert or update of profile_id on public.api_keys for each row execute function private.selection_same_org();

-- org_id never moves (a row cannot be re-parented into another tenant)
create function private.selection_org_fixed() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.org_id <> old.org_id then raise exception 'org_id cannot change' using errcode = '23514'; end if;
  return new;
end $$;
revoke all on function private.selection_org_fixed() from public, anon, authenticated;
create trigger model_profiles_org_fixed before update of org_id on public.model_profiles for each row execute function private.selection_org_fixed();
create trigger model_rules_org_fixed before update of org_id on public.model_rules for each row execute function private.selection_org_fixed();

-- ---------------------------------------------------------------- RLS
alter table public.model_profiles enable row level security;
alter table public.model_profiles force row level security;
alter table public.model_rules enable row level security;
alter table public.model_rules force row level security;
revoke all on public.model_profiles, public.model_rules from anon, authenticated;
grant select, insert, update, delete on public.model_profiles, public.model_rules to authenticated;

create policy model_profiles_select on public.model_profiles for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy model_profiles_insert on public.model_profiles for insert to authenticated
  with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy model_profiles_update on public.model_profiles for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer']))
  with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy model_profiles_delete on public.model_profiles for delete to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer']));

create policy model_rules_select on public.model_rules for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy model_rules_insert on public.model_rules for insert to authenticated
  with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy model_rules_update on public.model_rules for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer']))
  with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy model_rules_delete on public.model_rules for delete to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer']));

-- every change is in the audit log
create trigger model_profiles_audit after insert or update or delete on public.model_profiles for each row execute function private.audit_row();
create trigger model_rules_audit after insert or update or delete on public.model_rules for each row execute function private.audit_row();
