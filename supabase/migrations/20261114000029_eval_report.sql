-- Module 3.9d: the numbers behind an evaluation report, computed in the database so the page, the CSV and the tests all read the
-- same aggregates. Both functions are SECURITY INVOKER: a caller sees only runs their role may read (RLS), anyone else gets no rows.
--   - latencies are percentiles by the NEAREST-RANK rule (percentile_disc: the ceil(p x n)-th smallest value) over the calls that answered;
--   - "answered" = the candidate call produced an answer; "scored" = the judge also produced a score; the average score is over scored rows only.

create function public.eval_report(p_run uuid) returns table (
  model text, results bigint, answered bigint, errors bigint, scored bigint, judge_errors bigint, avg_score numeric,
  wins bigint, ties bigint, losses bigint, cost_usd numeric, judge_cost_usd numeric, prompt_tokens bigint, completion_tokens bigint,
  latency_p50 int, latency_p95 int
) language sql stable security invoker set search_path = '' as $$
  select r.model, count(*), count(r.answer), count(r.error), count(r.score), count(r.judge_error), round(avg(r.score), 6),
         count(*) filter (where r.verdict = 'win'), count(*) filter (where r.verdict = 'tie'), count(*) filter (where r.verdict = 'loss'),
         coalesce(sum(r.cost_usd), 0), coalesce(sum(r.judge_cost_usd), 0), coalesce(sum(r.prompt_tokens), 0)::bigint, coalesce(sum(r.completion_tokens), 0)::bigint,
         (percentile_disc(0.5) within group (order by r.latency_ms) filter (where r.error is null))::int,
         (percentile_disc(0.95) within group (order by r.latency_ms) filter (where r.error is null))::int
    from public.eval_results r
   where r.run_id = p_run
   group by r.model
   order by r.model
$$;
revoke all on function public.eval_report(uuid) from public, anon;
grant execute on function public.eval_report(uuid) to authenticated, service_role;

-- The items where a candidate did worst: ranked by the LOWEST score any candidate got, then by the average (both ascending).
create function public.eval_worst_items(p_run uuid, p_limit int default 20) returns table (item_id uuid, worst_score numeric, avg_score numeric, scored bigint)
language sql stable security invoker set search_path = '' as $$
  select r.item_id, min(r.score), round(avg(r.score), 6), count(r.score)
    from public.eval_results r
   where r.run_id = p_run and r.score is not null
   group by r.item_id
   order by min(r.score) asc, avg(r.score) asc, r.item_id asc
   limit greatest(1, least(coalesce(p_limit, 20), 100))
$$;
revoke all on function public.eval_worst_items(uuid, int) from public, anon;
grant execute on function public.eval_worst_items(uuid, int) to authenticated, service_role;
