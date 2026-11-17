insert into public.model_task_scores (org_id, model, task, quality, tenant_quality, samples, sources)
select org_a, 'fixture-model', 'qa', 0.85, 0.9, 40, '{"evals": 40}'::jsonb from ctx union all select org_b, 'fixture-model', 'qa', 0.85, 0.9, 40, '{"evals": 40}'::jsonb from ctx;
