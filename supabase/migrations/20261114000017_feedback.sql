-- Module 3.2a: feedback on individual requests (spec Feature 6 inputs: "user feedback sent back through a /v1/feedback
-- endpoint (thumbs up/down by request id)"). Feedback feeds the quality scores of later modules (3.12) and is shown in
-- the dashboard (3.2b).
--
-- Writes come only from the gateway (service role), which has already checked that the request belongs to the caller's
-- org. Members can read their org's feedback; they cannot write it directly (the dashboard path arrives in 3.2b).
-- One row per request and creator: sending feedback again for the same request updates it.

create table public.feedback (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  project_id  uuid not null references public.projects(id) on delete cascade,
  request_id  text not null check (request_id ~ '^req_[0-9a-f]{24}$'),
  -- thumbs up = 1 / down = -1; a numeric score alone leaves rating null. score is always set (up = 1, down = 0).
  rating      smallint check (rating in (-1, 1)),
  score       numeric(4, 3) not null check (score between 0 and 1),
  comment     text check (length(comment) <= 2000),
  labels      jsonb not null default '{}' check (jsonb_typeof(labels) = 'object' and pg_column_size(labels) <= 4096),
  source      text not null check (source in ('api', 'dashboard')),
  key_id      uuid references public.api_keys(id) on delete set null,
  user_id     uuid references auth.users(id) on delete set null,
  creator     text not null check (creator ~ '^(key|user):[0-9a-f-]{36}$'), -- who gave it: one row per request and creator
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (request_id, creator),
  check ((source = 'api' and key_id is not null) or (source = 'dashboard' and user_id is not null) or (key_id is null and user_id is null))
);
create index feedback_org_created on public.feedback (org_id, created_at desc);
create index feedback_project_created on public.feedback (project_id, created_at desc);

alter table public.feedback enable row level security;
alter table public.feedback force row level security;
revoke all on public.feedback from anon, authenticated;
grant select on public.feedback to authenticated;
create policy feedback_select on public.feedback for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));

-- service role only (the gateway): insert or update the caller's feedback for one request. The gateway passes the org
-- and project the REQUEST belongs to (from its own ownership lookup), and the key that sends the feedback.
create function public.feedback_upsert(p_org uuid, p_project uuid, p_request text, p_key uuid,
                                       p_rating smallint, p_score numeric, p_comment text, p_labels jsonb)
returns public.feedback language plpgsql security invoker set search_path = '' as $$
declare v public.feedback;
begin
  if not exists (select 1 from public.api_keys k where k.id = p_key and k.org_id = p_org) then
    raise exception 'key does not belong to org' using errcode = '22023';
  end if;
  if not exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) then
    raise exception 'project does not belong to org' using errcode = '22023';
  end if;
  insert into public.feedback (org_id, project_id, request_id, rating, score, comment, labels, source, key_id, creator)
  values (p_org, p_project, p_request, p_rating, p_score, nullif(p_comment, ''), coalesce(p_labels, '{}'), 'api', p_key, 'key:' || p_key)
  on conflict (request_id, creator) do update
    set rating = excluded.rating, score = excluded.score, comment = excluded.comment, labels = excluded.labels, updated_at = now()
    where public.feedback.org_id = excluded.org_id   -- never touch another org's row (ids are global, creators are per key)
  returning * into v;
  if v.id is null then
    raise exception 'feedback belongs to another org' using errcode = '42501';
  end if;
  return v;
end $$;
revoke all on function public.feedback_upsert(uuid, uuid, text, uuid, smallint, numeric, text, jsonb) from public, anon, authenticated;
grant execute on function public.feedback_upsert(uuid, uuid, text, uuid, smallint, numeric, text, jsonb) to service_role;
