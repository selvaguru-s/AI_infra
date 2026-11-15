-- Module 1.5: model catalog. Public models (owner_org_id is null) are platform-managed and readable
-- by every signed-in user; tenant-owned models (fine-tunes, module 5.5) are visible to that org only.
-- model_routes holds OUR provider cost and is NOT readable by tenants (gateway uses the service role;
-- a tenant-facing price view comes with billing, 2.8).

create table public.models (
  id uuid primary key default gen_random_uuid(),
  public_name text not null check (public_name ~ '^[a-z0-9][a-z0-9._/-]{0,99}$'),
  owner_org_id uuid references public.orgs(id) on delete cascade,
  display_name text not null,
  family text,
  capabilities jsonb not null default '{}',   -- chat, tools, vision, json, streaming, embeddings, reasoning
  context_length int not null check (context_length > 0),
  max_output_tokens int check (max_output_tokens > 0),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index models_public_name_key on public.models (public_name) where owner_org_id is null;
create unique index models_org_name_key on public.models (owner_org_id, public_name) where owner_org_id is not null;

create table public.model_aliases (
  alias text primary key check (alias ~ '^[a-z0-9][a-z0-9._/-]{0,99}$'),
  model_id uuid not null references public.models(id) on delete cascade
);
create index model_aliases_model_id_idx on public.model_aliases (model_id);

create table public.model_routes (
  id uuid primary key default gen_random_uuid(),
  model_id uuid not null references public.models(id) on delete cascade,
  provider text not null check (provider ~ '^[a-z0-9_-]+$'),
  provider_model_id text not null,
  priority int not null check (priority >= 1),          -- 1 = tried first
  input_price numeric(12,6) not null check (input_price >= 0),    -- USD per 1M input tokens (our cost)
  output_price numeric(12,6) not null check (output_price >= 0),  -- USD per 1M output tokens
  cached_input_price numeric(12,6) check (cached_input_price >= 0),
  region text not null default 'global',
  trains_on_data boolean not null default false,
  enabled boolean not null default true,
  verified_at timestamptz,                              -- null = price/id not yet checked against provider docs
  unique (model_id, priority),
  unique (model_id, provider, provider_model_id)
);

alter table public.models enable row level security;
alter table public.models force row level security;
alter table public.model_aliases enable row level security;
alter table public.model_aliases force row level security;
alter table public.model_routes enable row level security;
alter table public.model_routes force row level security;

revoke all on public.models, public.model_aliases, public.model_routes from anon, authenticated;
grant select on public.models, public.model_aliases to authenticated;

create policy models_select on public.models for select to authenticated
  using (enabled and (owner_org_id is null
         or private.has_role(owner_org_id, array['owner','admin','developer','analyst'])));
create policy model_aliases_select on public.model_aliases for select to authenticated
  using (exists (select 1 from public.models m where m.id = model_id));   -- inherits models RLS
-- model_routes: no policies, no grants => only service_role/postgres can read it.
