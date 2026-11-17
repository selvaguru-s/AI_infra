insert into public.prompts (org_id, project_id, slug)
select distinct on (p.org_id) p.org_id, p.id, 'fixture-prompt' from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
insert into public.prompt_versions (org_id, prompt_id, version, messages)
select org_id, id, 1, '[{"role":"user","content":"Hello {{name}}"}]'::jsonb from public.prompts where slug = 'fixture-prompt' and org_id in (select org_a from ctx union select org_b from ctx);
insert into public.prompt_labels (org_id, prompt_id, label, version_id)
select v.org_id, v.prompt_id, 'production', v.id from public.prompt_versions v join public.prompts p on p.id = v.prompt_id
where p.slug = 'fixture-prompt' and p.org_id in (select org_a from ctx union select org_b from ctx);
