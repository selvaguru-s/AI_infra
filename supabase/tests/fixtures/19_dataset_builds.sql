insert into public.dataset_builds (org_id, project_id, name)
select distinct on (p.org_id) p.org_id, p.id, 'fixture-build' from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
