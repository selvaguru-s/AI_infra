-- Module 3.2b: feedback from the dashboard (a signed-in user thumbs a request in Logs) + a per-model summary for Usage.
-- The dashboard calls the gateway (POST /admin/v1/feedback with the user's JWT); the gateway checks the role with
-- can_give_feedback (as the user), checks the request belongs to the org (request log), then writes with the service role.

-- the model that answered, copied from the request log when feedback is given (so Usage can group without ClickHouse joins)
alter table public.feedback add column model text check (length(model) <= 200);
create index feedback_org_model on public.feedback (org_id, model);

-- owners, admins and developers may label requests; analysts only read (their role is read-only)
create function public.can_give_feedback(p_org uuid) returns boolean language sql stable security invoker set search_path = ''
as $$ select private.has_role(p_org, array['owner', 'admin', 'developer']) $$;
revoke all on function public.can_give_feedback(uuid) from public, anon;
grant execute on function public.can_give_feedback(uuid) to authenticated;

-- feedback_upsert (3.2a) gains p_model
drop function public.feedback_upsert(uuid, uuid, text, uuid, smallint, numeric, text, jsonb);
create function public.feedback_upsert(p_org uuid, p_project uuid, p_request text, p_key uuid,
                                       p_rating smallint, p_score numeric, p_comment text, p_labels jsonb, p_model text default null)
returns public.feedback language plpgsql security invoker set search_path = '' as $$
declare v public.feedback;
begin
  if not exists (select 1 from public.api_keys k where k.id = p_key and k.org_id = p_org) then
    raise exception 'key does not belong to org' using errcode = '22023';
  end if;
  if not exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) then
    raise exception 'project does not belong to org' using errcode = '22023';
  end if;
  insert into public.feedback (org_id, project_id, request_id, rating, score, comment, labels, source, key_id, creator, model)
  values (p_org, p_project, p_request, p_rating, p_score, nullif(p_comment, ''), coalesce(p_labels, '{}'), 'api', p_key, 'key:' || p_key, nullif(p_model, ''))
  on conflict (request_id, creator) do update
    set rating = excluded.rating, score = excluded.score, comment = excluded.comment, labels = excluded.labels,
        model = coalesce(excluded.model, public.feedback.model), updated_at = now()
    where public.feedback.org_id = excluded.org_id
  returning * into v;
  if v.id is null then
    raise exception 'feedback belongs to another org' using errcode = '42501';
  end if;
  return v;
end $$;
revoke all on function public.feedback_upsert(uuid, uuid, text, uuid, smallint, numeric, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.feedback_upsert(uuid, uuid, text, uuid, smallint, numeric, text, jsonb, text) to service_role;

-- service role only: a user's thumb from the dashboard. Re-checks that the user may label in this org.
create function public.feedback_user_upsert(p_org uuid, p_project uuid, p_request text, p_user uuid, p_model text,
                                            p_rating smallint, p_comment text)
returns public.feedback language plpgsql security invoker set search_path = '' as $$
declare v public.feedback;
begin
  if p_rating is null or p_rating not in (-1, 1) then
    raise exception 'rating must be 1 or -1' using errcode = '22023';
  end if;
  if not exists (select 1 from public.org_members m where m.org_id = p_org and m.user_id = p_user and m.role in ('owner', 'admin', 'developer')) then
    raise exception 'user may not give feedback in this org' using errcode = '42501';
  end if;
  if not exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) then
    raise exception 'project does not belong to org' using errcode = '22023';
  end if;
  insert into public.feedback (org_id, project_id, request_id, rating, score, comment, source, user_id, creator, model)
  values (p_org, p_project, p_request, p_rating, case when p_rating = 1 then 1 else 0 end, nullif(btrim(p_comment), ''), 'dashboard', p_user, 'user:' || p_user, nullif(p_model, ''))
  on conflict (request_id, creator) do update
    set rating = excluded.rating, score = excluded.score, comment = excluded.comment,
        model = coalesce(excluded.model, public.feedback.model), updated_at = now()
    where public.feedback.org_id = excluded.org_id
  returning * into v;
  if v.id is null then
    raise exception 'feedback belongs to another org' using errcode = '42501';
  end if;
  return v;
end $$;
revoke all on function public.feedback_user_upsert(uuid, uuid, text, uuid, text, smallint, text) from public, anon, authenticated;
grant execute on function public.feedback_user_upsert(uuid, uuid, text, uuid, text, smallint, text) to service_role;

-- service role only: a user takes their thumb back
create function public.feedback_user_delete(p_org uuid, p_request text, p_user uuid) returns boolean
language sql security invoker set search_path = ''
as $$ with d as (delete from public.feedback f where f.org_id = p_org and f.request_id = p_request and f.creator = 'user:' || p_user returning 1)
      select exists (select 1 from d) $$;
revoke all on function public.feedback_user_delete(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.feedback_user_delete(uuid, text, uuid) to service_role;

-- per-model summary for the Usage page; runs as the caller, so RLS limits it to orgs they are a member of
create function public.feedback_summary(p_org uuid, p_from timestamptz, p_to timestamptz, p_project uuid default null)
returns table (model text, ratings bigint, ups bigint, downs bigint, avg_score numeric)
language sql stable security invoker set search_path = '' as $$
  select coalesce(f.model, '(unknown)'), count(*), count(*) filter (where f.rating = 1), count(*) filter (where f.rating = -1), round(avg(f.score), 3)
  from public.feedback f
  where f.org_id = p_org and f.created_at >= p_from and f.created_at < p_to and (p_project is null or f.project_id = p_project)
  group by 1 order by 2 desc, 1
$$;
revoke all on function public.feedback_summary(uuid, timestamptz, timestamptz, uuid) from public, anon;
grant execute on function public.feedback_summary(uuid, timestamptz, timestamptz, uuid) to authenticated;
