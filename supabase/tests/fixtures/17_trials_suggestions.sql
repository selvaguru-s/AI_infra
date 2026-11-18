insert into public.canary_trials (org_id, project_id, requested, current_model, candidate)
select distinct on (p.org_id) p.org_id, p.id, 'gpt-5', 'gpt-5', 'gpt-5-mini' from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
insert into public.model_suggestions (org_id, project_id, use_case, model, requested, option_model, kind, savings_usd, savings_pct, quality, current_quality, measured)
select distinct on (p.org_id) p.org_id, p.id, 'qa', 'gpt-5', 'gpt-5', 'gpt-5-mini', 'cheaper', 12.5, 0.8, 0.9, 0.92, true from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
