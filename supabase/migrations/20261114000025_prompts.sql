-- Module 3.7a: prompt management tables. A prompt is a named, versioned message template per project; versions are IMMUTABLE;
-- labels (production, staging, ...) point at one version each so "promote" and "rollback" are one row update.
-- The gateway renders them in 3.7b and the editor UI arrives in 3.7c.
--
-- Who may change what: owners, admins and developers write; analysts read (same as agents and rules).

-- messages template: a JSON array of {role, content}; {{name}} placeholders are filled in by the gateway
create function private.valid_prompt_messages(m jsonb) returns boolean language sql immutable set search_path = '' as $$
  select jsonb_typeof(m) = 'array' and jsonb_array_length(m) between 1 and 50 and pg_column_size(m) <= 200000
     and not exists (
       select 1 from jsonb_array_elements(m) e
       where jsonb_typeof(e) <> 'object'
          or e ->> 'role' is null or e ->> 'role' not in ('system', 'developer', 'user', 'assistant')
          or jsonb_typeof(e -> 'content') <> 'string'
          or length(e ->> 'content') > 50000
          or exists (select 1 from jsonb_object_keys(e) k where k not in ('role', 'content')))
$$;

-- default request parameters applied unless the caller overrides them
create function private.valid_prompt_params(p jsonb) returns boolean language sql immutable set search_path = '' as $$
  select jsonb_typeof(p) = 'object' and pg_column_size(p) <= 4096
     and (select bool_and(k in ('temperature', 'max_tokens', 'top_p', 'stop', 'seed')) from jsonb_object_keys(p) k) is not false
$$;

-- ---------------------------------------------------------------- tables
create table public.prompts (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  project_id  uuid not null references public.projects(id) on delete cascade,
  slug        text not null check (slug ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  description text check (length(description) <= 500),
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (project_id, slug)
);
create index prompts_org on public.prompts (org_id);

create table public.prompt_versions (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references public.orgs(id) on delete cascade,
  prompt_id     uuid not null references public.prompts(id) on delete cascade,
  version       int not null check (version >= 1),  -- assigned by the database: 1, 2, 3, ...
  messages      jsonb not null check (private.valid_prompt_messages(messages)),
  default_model text check (default_model is null or private.valid_model_name(default_model)),
  params        jsonb not null default '{}' check (private.valid_prompt_params(params)),
  note          text check (length(note) <= 500),
  created_by    uuid default auth.uid() references auth.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (prompt_id, version)
);
create index prompt_versions_org on public.prompt_versions (org_id);

create table public.prompt_labels (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  prompt_id   uuid not null references public.prompts(id) on delete cascade,
  label       text not null check (label ~ '^[a-z0-9][a-z0-9_-]{0,30}$'),   -- production, staging, ...
  version_id  uuid not null references public.prompt_versions(id) on delete cascade,
  updated_by  uuid default auth.uid() references auth.users(id) on delete set null,
  updated_at  timestamptz not null default now(),
  unique (prompt_id, label)
);
create index prompt_labels_org on public.prompt_labels (org_id);

-- ---------------------------------------------------------------- guards
create function private.prompts_guard() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  if tg_table_name = 'prompts' then
    if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
      raise exception 'project belongs to another organization' using errcode = '23514';
    end if;
    new.updated_at := now();
  elsif tg_table_name = 'prompt_versions' then
    select org_id into v_org from public.prompts where id = new.prompt_id for update; -- also serializes concurrent version numbers
    if v_org is distinct from new.org_id then raise exception 'prompt belongs to another organization' using errcode = '23514'; end if;
    new.version := coalesce((select max(version) from public.prompt_versions where prompt_id = new.prompt_id), 0) + 1;
    update public.prompts set updated_at = now() where id = new.prompt_id;
  elsif tg_table_name = 'prompt_labels' then
    if not exists (select 1 from public.prompts p where p.id = new.prompt_id and p.org_id = new.org_id)
       or not exists (select 1 from public.prompt_versions v where v.id = new.version_id and v.prompt_id = new.prompt_id and v.org_id = new.org_id) then
      raise exception 'label must point to a version of its own prompt' using errcode = '23514';
    end if;
    new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function private.prompts_guard() from public, anon, authenticated;
create trigger prompts_guard before insert or update on public.prompts for each row execute function private.prompts_guard();
create trigger prompt_versions_guard before insert on public.prompt_versions for each row execute function private.prompts_guard();
create trigger prompt_labels_guard before insert or update on public.prompt_labels for each row execute function private.prompts_guard();

-- versions never change; org, project and prompt never move
create function private.prompts_immutable() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_table_name = 'prompt_versions' then raise exception 'prompt versions are immutable: create a new version' using errcode = '23514'; end if;
  if new.org_id <> old.org_id or new.prompt_id is distinct from old.prompt_id then raise exception 'org and prompt cannot change' using errcode = '42501'; end if;
  return new;
end $$;
revoke all on function private.prompts_immutable() from public, anon, authenticated;
create trigger prompt_versions_immutable before update on public.prompt_versions for each row execute function private.prompts_immutable();
create trigger prompt_labels_fixed before update on public.prompt_labels for each row execute function private.prompts_immutable();
create function private.prompts_org_fixed() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.org_id <> old.org_id or new.project_id <> old.project_id then raise exception 'org and project cannot change' using errcode = '42501'; end if;
  return new;
end $$;
revoke all on function private.prompts_org_fixed() from public, anon, authenticated;
create trigger prompts_fixed before update on public.prompts for each row execute function private.prompts_org_fixed();

-- ---------------------------------------------------------------- RLS
alter table public.prompts enable row level security;        alter table public.prompts force row level security;
alter table public.prompt_versions enable row level security; alter table public.prompt_versions force row level security;
alter table public.prompt_labels enable row level security;   alter table public.prompt_labels force row level security;
revoke all on public.prompts, public.prompt_versions, public.prompt_labels from anon, authenticated;
grant select, insert, update, delete on public.prompts, public.prompt_labels to authenticated;
grant select, insert on public.prompt_versions to authenticated;  -- immutable: no update, and versions go away only with their prompt

create policy prompts_select on public.prompts for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy prompts_insert on public.prompts for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy prompts_update on public.prompts for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy prompts_delete on public.prompts for delete to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer']));

create policy prompt_versions_select on public.prompt_versions for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy prompt_versions_insert on public.prompt_versions for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));

create policy prompt_labels_select on public.prompt_labels for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy prompt_labels_insert on public.prompt_labels for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy prompt_labels_update on public.prompt_labels for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy prompt_labels_delete on public.prompt_labels for delete to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer']));

-- every change is in the audit log
create trigger prompts_audit after insert or update or delete on public.prompts for each row execute function private.audit_row();
create trigger prompt_versions_audit after insert on public.prompt_versions for each row execute function private.audit_row();
create trigger prompt_labels_audit after insert or update or delete on public.prompt_labels for each row execute function private.audit_row();
