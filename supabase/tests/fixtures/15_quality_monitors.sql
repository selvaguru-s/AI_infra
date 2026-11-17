insert into public.quality_monitors (org_id, project_id, name, rubric_text)
select distinct on (p.org_id) p.org_id, p.id, 'fixture-monitor', 'Judge whether the answer is correct.' from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
