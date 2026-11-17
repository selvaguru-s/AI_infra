insert into public.eval_rubrics (org_id, name, instructions)
select org_a, 'fixture-rubric', 'Judge whether the answer is polite and complete.' from ctx union all select org_b, 'fixture-rubric', 'Judge whether the answer is polite and complete.' from ctx;
insert into public.eval_runs (org_id, project_id, dataset_id, candidates, judge_model, rubric_kind, rubric_text)
select d.org_id, d.project_id, d.id, array['gpt-5-mini'], 'gpt-5-mini', 'correctness', 'Judge whether the answer is correct.'
from public.datasets d where d.name = 'fixture-dataset' and d.org_id in (select org_a from ctx union select org_b from ctx);
insert into public.eval_results (org_id, run_id, item_id, model, answer, score)
select r.org_id, r.id, i.id, 'gpt-5-mini', 'fixture answer', 0.8
from public.eval_runs r join public.dataset_items i on i.dataset_id = r.dataset_id where r.org_id in (select org_a from ctx union select org_b from ctx);
