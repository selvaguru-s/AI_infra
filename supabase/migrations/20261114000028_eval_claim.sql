-- Module 3.9b: the eval worker claims runs through this function (service role only).
--   - picks the oldest QUEUED run, or a RUNNING run whose worker stopped heartbeating (crashed): crash-safe resume;
--   - an org never has more than p_per_org runs running at once (fresh heartbeat), so one tenant cannot hog the workers;
--   - FOR UPDATE SKIP LOCKED: two workers never claim the same run.
-- Returns the claimed run (null columns when nothing is claimable).
create function public.eval_claim_run(p_worker text, p_stale_seconds int default 120, p_per_org int default 2) returns setof public.eval_runs
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid;
begin
  select r.id into v_id from public.eval_runs r
   where (r.status = 'queued' or (r.status = 'running' and r.heartbeat_at < now() - make_interval(secs => p_stale_seconds)))
     and (select count(*) from public.eval_runs x
           where x.org_id = r.org_id and x.status = 'running' and x.id <> r.id
             and x.heartbeat_at >= now() - make_interval(secs => p_stale_seconds)) < p_per_org
   order by r.created_at
   limit 1
   for update skip locked;
  if v_id is null then return; end if;
  return query
    update public.eval_runs set status = 'running', started_at = coalesce(started_at, now()), heartbeat_at = now()
     where id = v_id returning *;
end $$;
revoke all on function public.eval_claim_run(text, int, int) from public, anon, authenticated;
grant execute on function public.eval_claim_run(text, int, int) to service_role;
