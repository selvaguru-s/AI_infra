insert into public.model_profiles (org_id, name, mode, fixed_model)
select org_a, 'fixture-agent', 'specific', 'gpt-5-mini' from ctx union all select org_b, 'fixture-agent', 'specific', 'gpt-5-mini' from ctx;
insert into public.model_rules (org_id, scope, pattern, action, target)
select org_a, 'org', 'gpt-4o*', 'model', 'gpt-5-mini' from ctx union all select org_b, 'org', 'gpt-4o*', 'model', 'gpt-5-mini' from ctx;
