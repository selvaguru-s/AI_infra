-- Module 3.4a: semantic cache storage (spec Feature 5: "Embed the last user message; if a past prompt in the same project
-- is above a similarity threshold (default 0.95), return its answer"; "semantic cache in pgvector, namespaced by org_id and
-- project_id. Never shared across tenants").
--
-- Design (see docs/decisions.md):
--   * A namespace is (org, project, model, system prompt hash). A lookup only ever reads ONE namespace, by an ordinary
--     btree index, and computes exact cosine similarity there. No approximate (HNSW) index: it searches all tenants'
--     vectors first and filters afterwards, which can miss a tenant's own match. Exactness keeps isolation simple.
--   * Each namespace keeps at most 5,000 entries (oldest evicted), so an exact scan stays bounded (measured: ~21 ms of database
--     time for a full namespace of 5,000 vectors on the hosted dev project; small namespaces are far faster).
--   * Only the gateway (service role) reads or writes entries. Members see counts only (semantic_cache_stats).
--   * Vectors are 512-dimensional and unit length (internal/embed, plan D3), so cosine similarity = 1 - cosine distance.

create extension if not exists vector with schema extensions;

create table public.semantic_cache (
  id                bigint generated always as identity primary key,
  org_id            uuid not null references public.orgs(id) on delete cascade,
  project_id        uuid not null references public.projects(id) on delete cascade,
  model             text not null check (length(model) between 1 and 200),
  system_hash       text not null default '' check (system_hash ~ '^[0-9a-f]{0,64}$'),   -- '' = no system prompt
  prompt_hash       text not null check (prompt_hash ~ '^[0-9a-f]{32,64}$'),           -- the exact prompt (dedup)
  embedding         extensions.vector(512) not null,
  response          jsonb not null check (pg_column_size(response) <= 1048576),         -- the stored answer, <= 1 MB
  provider          text not null default '',
  prompt_tokens     int not null default 0 check (prompt_tokens >= 0),
  completion_tokens int not null default 0 check (completion_tokens >= 0),
  cost_usd          numeric(18, 8) not null default 0 check (cost_usd >= 0),             -- what the original call cost (shown as "saved")
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  hits              int not null default 0,
  last_hit_at       timestamptz,
  unique (org_id, project_id, model, system_hash, prompt_hash)
);
create index semantic_cache_namespace on public.semantic_cache (org_id, project_id, model, system_hash, created_at desc);
create index semantic_cache_expiry on public.semantic_cache (expires_at);

alter table public.semantic_cache enable row level security;
alter table public.semantic_cache force row level security;
revoke all on public.semantic_cache from anon, authenticated; -- no policies for members: entries contain answers
-- (the service role bypasses RLS; only the gateway uses it)

-- the namespace limit
create function private.semantic_cache_cap() returns int language sql immutable set search_path = '' as $$ select 5000 $$;

-- service role only: the best entry of ONE namespace at or above the threshold, counted as a hit.
create function public.semantic_lookup(p_org uuid, p_project uuid, p_model text, p_system_hash text, p_embedding text, p_threshold float8)
returns table (id bigint, similarity float8, response jsonb, provider text, prompt_tokens int, completion_tokens int, cost_usd numeric, created_at timestamptz)
language plpgsql security invoker set search_path = '' as $$
#variable_conflict use_column
declare v_query extensions.vector(512) := p_embedding::extensions.vector(512);
begin
  if p_threshold is null or p_threshold < 0.5 or p_threshold > 1 then
    raise exception 'threshold must be between 0.5 and 1' using errcode = '22023';
  end if;
  return query
  with best as (
    select c.id, 1 - extensions.cosine_distance(c.embedding, v_query) as sim
      from public.semantic_cache c
     where c.org_id = p_org and c.project_id = p_project and c.model = p_model and c.system_hash = coalesce(p_system_hash, '')
       and c.expires_at > now()
     order by extensions.cosine_distance(c.embedding, v_query)
     limit 1
  ), hit as (
    update public.semantic_cache c set hits = c.hits + 1, last_hit_at = now()
      from best where c.id = best.id and best.sim >= p_threshold
    returning c.id, best.sim, c.response, c.provider, c.prompt_tokens, c.completion_tokens, c.cost_usd, c.created_at
  )
  select * from hit;
end $$;
revoke all on function public.semantic_lookup(uuid, uuid, text, text, text, float8) from public, anon, authenticated;
grant execute on function public.semantic_lookup(uuid, uuid, text, text, text, float8) to service_role;

-- service role only: store (or refresh) an answer. Expired entries of the namespace are removed, and the namespace is
-- trimmed to the cap, oldest first.
create function public.semantic_store(p_org uuid, p_project uuid, p_model text, p_system_hash text, p_prompt_hash text, p_embedding text,
                                      p_response jsonb, p_provider text, p_prompt_tokens int, p_completion_tokens int, p_cost_usd numeric, p_ttl_seconds int)
returns bigint language plpgsql security invoker set search_path = '' as $$
#variable_conflict use_column
declare v_id bigint;
begin
  if not exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) then
    raise exception 'project does not belong to org' using errcode = '22023';
  end if;
  if p_ttl_seconds is null or p_ttl_seconds < 60 or p_ttl_seconds > 30 * 86400 then
    raise exception 'ttl must be between 60 seconds and 30 days' using errcode = '22023';
  end if;
  insert into public.semantic_cache (org_id, project_id, model, system_hash, prompt_hash, embedding, response, provider,
                                     prompt_tokens, completion_tokens, cost_usd, expires_at)
  values (p_org, p_project, p_model, coalesce(p_system_hash, ''), p_prompt_hash, p_embedding::extensions.vector(512), p_response,
          coalesce(p_provider, ''), coalesce(p_prompt_tokens, 0), coalesce(p_completion_tokens, 0), coalesce(p_cost_usd, 0),
          now() + make_interval(secs => p_ttl_seconds))
  on conflict (org_id, project_id, model, system_hash, prompt_hash) do update
    set embedding = excluded.embedding, response = excluded.response, provider = excluded.provider,
        prompt_tokens = excluded.prompt_tokens, completion_tokens = excluded.completion_tokens, cost_usd = excluded.cost_usd,
        created_at = now(), expires_at = excluded.expires_at
  returning semantic_cache.id into v_id;

  delete from public.semantic_cache c
   where c.org_id = p_org and c.project_id = p_project and c.model = p_model and c.system_hash = coalesce(p_system_hash, '')
     and (c.expires_at <= now()
          or c.id in (select c2.id from public.semantic_cache c2
                       where c2.org_id = p_org and c2.project_id = p_project and c2.model = p_model and c2.system_hash = coalesce(p_system_hash, '')
                       order by c2.created_at desc, c2.id desc offset private.semantic_cache_cap())); -- id breaks same-instant ties
  return v_id;
end $$;
revoke all on function public.semantic_store(uuid, uuid, text, text, text, text, jsonb, text, int, int, numeric, int) from public, anon, authenticated;
grant execute on function public.semantic_store(uuid, uuid, text, text, text, text, jsonb, text, int, int, numeric, int) to service_role;

-- service role only: delete expired entries everywhere (run daily; stores also clean their own namespace)
create function public.semantic_cache_purge_expired() returns bigint language sql security invoker set search_path = ''
as $$ with d as (delete from public.semantic_cache where expires_at <= now() returning 1) select count(*) from d $$;
revoke all on function public.semantic_cache_purge_expired() from public, anon, authenticated;
grant execute on function public.semantic_cache_purge_expired() to service_role;

-- members: how big the cache is and how often it answered, per project and model (no prompts, no answers)
create function private.semantic_cache_stats(p_org uuid)
returns table (project_id uuid, model text, entries bigint, hits bigint, saved_usd numeric)
language sql stable security definer set search_path = '' as $$
  select c.project_id, c.model, count(*), coalesce(sum(c.hits), 0), coalesce(sum(c.hits * c.cost_usd), 0)
    from public.semantic_cache c
   where c.org_id = p_org and c.expires_at > now()
     and private.has_role(p_org, array['owner', 'admin', 'developer', 'analyst'])
   group by 1, 2 order by 4 desc, 3 desc
$$;
revoke all on function private.semantic_cache_stats(uuid) from public, anon;
grant execute on function private.semantic_cache_stats(uuid) to authenticated;
create function public.semantic_cache_stats(p_org uuid)
returns table (project_id uuid, model text, entries bigint, hits bigint, saved_usd numeric)
language sql stable security invoker set search_path = '' as $$ select * from private.semantic_cache_stats(p_org) $$;
revoke all on function public.semantic_cache_stats(uuid) from public, anon;
grant execute on function public.semantic_cache_stats(uuid) to authenticated;
