-- Module 1.18: request log (TEMPORARY Postgres store; module 2.1 moves this to ClickHouse).
-- Written ONLY by the log worker with the service key. Org members read their own org's rows; nobody
-- can write through the Data API. Prompt/response bodies are NOT stored here (opt-in, later).
create table public.requests (
  request_id text primary key check (length(request_id) between 1 and 64),
  created_at timestamptz not null,
  org_id uuid not null,            -- no FK: logs must outlive/insert independently of tenant rows
  project_id uuid not null,
  key_id uuid not null,
  key_prefix text not null,
  api text not null,               -- chat | messages | responses | embeddings | count_tokens
  stream boolean not null default false,
  model_requested text,
  model text,
  provider text,
  credential_source text,          -- platform | byok
  status int not null,
  error_code text,
  outcome text,                    -- streams: completed | upstream_error | client_disconnected
  cache text check (cache in ('hit','miss','bypass')),
  prompt_tokens int not null default 0,
  completion_tokens int not null default 0,
  cached_tokens int not null default 0,
  cache_creation_tokens int not null default 0,
  cost_usd numeric(14,8) not null default 0,        -- provider list cost of THIS request (0 for cache hits)
  saved_cost_usd numeric(14,8) not null default 0,  -- cache hits: what the original call cost
  latency_ms int not null default 0,
  ttft_ms int,
  attempts int not null default 0,
  route_trail text,
  tags jsonb not null default '{}'
);
create index requests_org_created_idx on public.requests (org_id, created_at desc);
create index requests_project_created_idx on public.requests (project_id, created_at desc);
create index requests_key_created_idx on public.requests (key_id, created_at desc);

alter table public.requests enable row level security;
alter table public.requests force row level security;
revoke all on public.requests from anon, authenticated;
grant select on public.requests to authenticated;
create policy requests_select on public.requests for select to authenticated
  using (private.has_role(org_id, array['owner','admin','developer','analyst']));
