-- Module 3.9d test: eval_report and eval_worst_items (exact aggregates, nearest-rank percentiles, RLS). One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;
create function pg_temp.denied(q text, msg text, state text default '42501') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003d00a1', 'er-owner@t.test'), ('00000000-0000-0000-0000-0000003d00b1', 'er-other@t.test'), ('00000000-0000-0000-0000-0000003d00a2', 'er-analyst@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003d00a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003d00b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id = '00000000-0000-0000-0000-0000003d00a2');
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000003d00a2', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'er-proj') returning id as proj \gset
insert into public.datasets (org_id, project_id, name) values (:'org', :'proj', 'er-set') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages) select :'org', :'ds', ('[{"role":"user","content":"q' || g || '"}]')::jsonb from generate_series(1, 10) g;
insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (:'org', :'proj', :'ds', array['alpha', 'beta'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.') returning id as run \gset

-- alpha: 10 calls. Items 1-8 scored 0.1..0.8 (latency 100..800), verdicts 3 win / 2 tie / 3 loss; item 9 failed (error, latency 9000 must NOT count);
--        item 10 answered but the judge failed. beta: 10 scored 0.9 each, latency 10..100, all ties.
with it as (select id, row_number() over (order by input_messages::text, id) as n from public.dataset_items where dataset_id = :'ds')
insert into public.eval_results (org_id, run_id, item_id, model, answer, score, verdict, error, judge_error, cost_usd, judge_cost_usd, prompt_tokens, completion_tokens, latency_ms)
select :'org', :'run', id, 'alpha',
       case when n <= 8 or n = 10 then 'a' end,
       case when n <= 8 then n / 10.0 end,
       case when n in (1, 2, 3) then 'win' when n in (4, 5) then 'tie' when n in (6, 7, 8) then 'loss' end,
       case when n = 9 then 'provider error' end,
       case when n = 10 then 'judge reply was not JSON' end,
       0.001, 0.0002, 10, 5, case when n = 9 then 9000 else n * 100 end
  from it;
with it as (select id, row_number() over (order by input_messages::text, id) as n from public.dataset_items where dataset_id = :'ds')
insert into public.eval_results (org_id, run_id, item_id, model, answer, score, verdict, cost_usd, judge_cost_usd, prompt_tokens, completion_tokens, latency_ms)
select :'org', :'run', id, 'beta', 'b', 0.9, 'tie', 0.002, 0.0003, 20, 8, n * 10 from it;

select pg_temp.as_user('00000000-0000-0000-0000-0000003d00a2'); -- an analyst may read reports
select pg_temp.check((select count(*) from public.eval_report(:'run')) = 2, 'one row per candidate model');
select pg_temp.check((select results = 10 and answered = 9 and errors = 1 and scored = 8 and judge_errors = 1 from public.eval_report(:'run') where model = 'alpha'), 'alpha: 10 calls, 9 answered, 1 failed, 8 scored, 1 judge error');
select pg_temp.check((select avg_score = 0.45 from public.eval_report(:'run') where model = 'alpha'), 'alpha: average over the 8 scored rows only (0.45)');
select pg_temp.check((select wins = 3 and ties = 2 and losses = 3 from public.eval_report(:'run') where model = 'alpha'), 'alpha: 3 wins, 2 ties, 3 losses');
select pg_temp.check((select cost_usd = 0.01 and judge_cost_usd = 0.002 and prompt_tokens = 100 and completion_tokens = 50 from public.eval_report(:'run') where model = 'alpha'), 'alpha: cost, judge cost and tokens are exact sums');
-- alpha latencies of answered calls: 100,200,...,800,1000 (item 9 failed, its 9000 is excluded): n = 9, p50 = 5th = 500, p95 = ceil(.95 x 9) = 9th = 1000
select pg_temp.check((select latency_p50 = 500 and latency_p95 = 1000 from public.eval_report(:'run') where model = 'alpha'), 'alpha: nearest-rank p50 = 500 and p95 = 1000, failed calls excluded');
select pg_temp.check((select scored = 10 and avg_score = 0.9 and wins = 0 and ties = 10 and losses = 0 and latency_p50 = 50 and latency_p95 = 100 and cost_usd = 0.02 from public.eval_report(:'run') where model = 'beta'), 'beta: 10 scored 0.9, all ties, p50 = 50, p95 = 100, cost 0.02');

-- worst items: ranked by the lowest score any candidate got
select pg_temp.check((select array_agg(worst_score order by worst_score, item_id) from public.eval_worst_items(:'run', 3)) = array[0.1, 0.2, 0.3], 'worst 3 items by lowest score: 0.1, 0.2, 0.3');
select pg_temp.check((select count(*) from public.eval_worst_items(:'run')) = 10, 'default limit 20 returns every item that has at least one score (here all 10, beta scored them all)');
select pg_temp.check((select scored = 2 and avg_score = 0.5 from public.eval_worst_items(:'run', 1)), 'the worst item (0.1 and 0.9) has both candidates scored, average 0.5');
select pg_temp.check((select count(*) from public.eval_worst_items(:'run', 1000)) <= 100 and (select count(*) from public.eval_worst_items(:'run', 0)) = 1, 'the limit is clamped to 1..100');
reset role;

-- another org sees nothing through the same functions (invoker + RLS)
select pg_temp.as_user('00000000-0000-0000-0000-0000003d00b1');
select pg_temp.check((select count(*) from public.eval_report(:'run')) = 0 and (select count(*) from public.eval_worst_items(:'run')) = 0, 'another org gets no rows');
reset role;
do $$ begin raise notice 'EVAL REPORT 3.9d TESTS PASSED'; end $$;
rollback;
