-- Module 3.9a test: eval runs, results and rubrics (roles, guards, freezing, worker-only writes, cascade). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003900a1', 'ev-owner@t.test'), ('00000000-0000-0000-0000-0000003900b1', 'ev-other@t.test'),
  ('00000000-0000-0000-0000-0000003900a2', 'ev-analyst@t.test'), ('00000000-0000-0000-0000-0000003900a3', 'ev-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003900a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003900b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000003900a2', '00000000-0000-0000-0000-0000003900a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000003900a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000003900a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'ev-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ev-other-proj') returning id as other_proj \gset
-- datasets: 3 items, one excluded; an empty one; another org's
insert into public.datasets (org_id, project_id, name) values (:'org', :'proj', 'ev-set') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, included) values
  (:'org', :'ds', '[{"role":"user","content":"one"}]', 'answer one', 'want one', true),
  (:'org', :'ds', '[{"role":"user","content":"two"}]', 'answer two', null, true),
  (:'org', :'ds', '[{"role":"user","content":"three"}]', 'answer three', null, false);
insert into public.datasets (org_id, project_id, name) values (:'org', :'proj', 'ev-empty') returning id as ds_empty \gset
insert into public.datasets (org_id, project_id, name) values (:'other', :'other_proj', 'ev-theirs') returning id as other_ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages) values (:'other', :'other_ds', '[{"role":"user","content":"x"}]');

-- rubrics
select pg_temp.as_user('00000000-0000-0000-0000-0000003900a3');
insert into public.eval_rubrics (org_id, name, instructions) values (:'org', 'tone', 'Judge whether the answer is polite and complete.') returning id as rub \gset
select pg_temp.denied(format($f$insert into public.eval_rubrics (org_id, name, instructions) values (%L, 'tone', 'Another polite instruction text.')$f$, :'org'), 'rubric names are unique per org', '23505');
select pg_temp.denied(format($f$insert into public.eval_rubrics (org_id, name, instructions) values (%L, 'short', 'too short')$f$, :'org'), 'instructions need real content', '23514');

-- stats feed the estimate: included items only
select pg_temp.check((select items = 2 and answers = 2 and messages = 2 and answer_chars = length('answer one') + length('answer two') and expected_chars = length('want one') from public.dataset_stats(:'ds')), 'dataset_stats counts included items only');
select pg_temp.check((select items = 0 from public.dataset_stats(:'other_ds')), 'dataset_stats of another org''s dataset sees nothing (RLS)');

-- creating a run
insert into public.eval_runs (org_id, project_id, dataset_id, name, candidates, judge_model, rubric_kind, rubric_text, estimate, max_cost_usd)
  values (:'org', :'proj', :'ds', 'first', array['gpt-5-mini', 'claude-haiku-5-5'], 'gpt-5-mini', 'custom', 'Judge whether the answer is polite and complete.', '{"total_usd": 0.01}', 1.5) returning id as run \gset
select pg_temp.check((select status = 'queued' and progress_total = 4 and progress_done = 0 and created_by = '00000000-0000-0000-0000-0000003900a3' from public.eval_runs where id = :'run'), 'a run starts queued; progress_total = included items x candidates (2 x 2)');
select pg_temp.check((select frozen and frozen_at is not null from public.datasets where id = :'ds'), 'the first run freezes its dataset');
select pg_temp.denied(format($f$update public.dataset_items set label = 'x' where dataset_id = %L$f$, :'ds'), 'so its items can no longer change', '23514');

-- validation and guards
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds_empty'), 'a dataset without included items cannot be evaluated', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'other_ds'), 'a run cannot use another org''s dataset', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['Bad Model!'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds'), 'candidate names are validated', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, '{}', 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds'), 'at least one candidate', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['a','b','c','d','e','f','g'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds'), 'at most 6 candidates', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'vibes', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds'), 'rubric kind is one of the known kinds', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text, status) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.', 'done')$f$, :'org', :'proj', :'ds'), 'a tenant cannot create a finished run', '23514');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text, max_cost_usd) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.', 0)$f$, :'org', :'proj', :'ds'), 'a cost cap must be positive', '23514');

-- a tenant may only ask for cancellation
update public.eval_runs set cancel_requested = true where id = :'run';
select pg_temp.check((select cancel_requested from public.eval_runs where id = :'run'), 'a developer can request cancellation');
select pg_temp.denied(format($f$update public.eval_runs set status = 'done' where id = %L$f$, :'run'), 'but cannot set the status (no column privilege)');
select pg_temp.denied(format($f$update public.eval_runs set progress_done = 4 where id = %L$f$, :'run'), 'or the progress');
select pg_temp.denied(format($f$update public.eval_runs set candidates = array['gpt-5'] where id = %L$f$, :'run'), 'or the candidates');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, score) select %L, %L, id, 'gpt-5-mini', 1 from public.dataset_items where dataset_id = %L limit 1$f$, :'org', :'run', :'ds'), 'results are written by the worker only (no insert privilege)');
delete from public.eval_runs where id = :'run';
select pg_temp.check((select count(*) from public.eval_runs where id = :'run') = 1, 'a queued run cannot be deleted (cancel it instead)');
reset role;

-- the worker (service role = no auth.uid) runs the job and records results
update public.eval_runs set status = 'running', started_at = now(), heartbeat_at = now() where id = :'run';
select id as item1 from public.dataset_items where dataset_id = :'ds' and original_answer = 'answer one' \gset
select id as item2 from public.dataset_items where dataset_id = :'ds' and original_answer = 'answer two' \gset
select id as item3 from public.dataset_items where dataset_id = :'ds' and original_answer = 'answer three' \gset
insert into public.eval_results (org_id, run_id, item_id, model, answer, score, reason, verdict, cost_usd, judge_cost_usd, prompt_tokens, completion_tokens, latency_ms, request_id)
  values (:'org', :'run', :'item1', 'gpt-5-mini', 'candidate answer', 0.9, 'correct', 'win', 0.0001, 0.00002, 20, 8, 350, 'req_000000000000000000000001');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, score) values (%L, %L, %L, 'gpt-5-mini', 0.5)$f$, :'org', :'run', :'item1'), 'one result per run, item and model (a resumed worker cannot duplicate)', '23505');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, score) values (%L, %L, %L, 'gpt-5', 0.5)$f$, :'org', :'run', :'item1'), 'the model must be a candidate of the run', '23514');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, score) values (%L, %L, %L, 'gpt-5-mini', 0.5)$f$, :'org', :'run', (select id from public.dataset_items where dataset_id = :'other_ds' limit 1)), 'the item must belong to the run''s dataset', '23514');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, score) values (%L, %L, %L, 'gpt-5-mini', 1.5)$f$, :'other', :'run', :'item2'), 'the result''s org must match the run''s', '23514');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, score) values (%L, %L, %L, 'gpt-5-mini', 1.5)$f$, :'org', :'run', :'item2'), 'scores are between 0 and 1', '23514');
select pg_temp.denied(format($f$insert into public.eval_results (org_id, run_id, item_id, model, verdict) values (%L, %L, %L, 'gpt-5-mini', 'draw')$f$, :'org', :'run', :'item2'), 'verdicts are win, tie or loss', '23514');
insert into public.eval_results (org_id, run_id, item_id, model, error) values (:'org', :'run', :'item2', 'gpt-5-mini', 'provider error: 500');
insert into public.eval_results (org_id, run_id, item_id, model, answer, judge_error) values (:'org', :'run', :'item1', 'claude-haiku-5-5', 'another answer', 'judge reply was not JSON');
update public.eval_runs set progress_done = 3, totals = '{"cost_usd": 0.00012}' where id = :'run';
select pg_temp.check((select progress_done = 3 and (totals ->> 'cost_usd')::numeric = 0.00012 from public.eval_runs where id = :'run'), 'the worker records progress and totals');
select pg_temp.denied(format($f$update public.eval_runs set rubric_text = 'Something else entirely here.' where id = %L$f$, :'run'), 'even the worker cannot rewrite a run''s setup', '42501');

-- analysts read, never write
select pg_temp.as_user('00000000-0000-0000-0000-0000003900a2');
select pg_temp.check((select count(*) from public.eval_runs where org_id = :'org') = 1 and (select count(*) from public.eval_results where org_id = :'org') = 3 and (select count(*) from public.eval_rubrics where org_id = :'org') = 1, 'an analyst reads runs, results and rubrics');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds'), 'an analyst cannot start a run');
update public.eval_runs set cancel_requested = false where id = :'run';
reset role;
select pg_temp.check((select cancel_requested from public.eval_runs where id = :'run'), 'an analyst cannot change a run (no rows updated)');

-- another org sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000003900b1');
select pg_temp.check((select count(*) from public.eval_runs where org_id = :'org') = 0 and (select count(*) from public.eval_results where org_id = :'org') = 0 and (select count(*) from public.eval_rubrics where org_id = :'org') = 0, 'another org sees none of it');
select pg_temp.denied(format($f$insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text) values (%L, %L, %L, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.')$f$, :'org', :'proj', :'ds'), 'another org cannot start a run here');
reset role;

-- finishing, deleting
update public.eval_runs set status = 'done', finished_at = now(), progress_done = 4 where id = :'run';
select pg_temp.denied(format($f$update public.eval_runs set status = 'running' where id = %L$f$, :'run'), 'a finished run cannot change', '23514');
select pg_temp.as_user('00000000-0000-0000-0000-0000003900a3');
select pg_temp.denied(format($f$delete from public.datasets where id = %L$f$, :'ds'), 'a dataset with runs cannot be deleted', '23503');
delete from public.eval_runs where id = :'run';
select pg_temp.check((select count(*) from public.eval_runs where id = :'run') = 0 and (select count(*) from public.eval_results where run_id = :'run') = 0, 'a finished run can be deleted, with its results');
delete from public.datasets where id = :'ds';
select pg_temp.check((select count(*) from public.datasets where id = :'ds') = 0, 'and then its dataset can be deleted');
reset role;
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'eval%') >= 3, 'rubric and run changes are in the audit log');
do $$ begin raise notice 'EVALS 3.9 TESTS PASSED'; end $$;
rollback;
