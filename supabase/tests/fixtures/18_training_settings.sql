insert into public.project_training_settings (project_id, org_id, collect, accepted_terms_version, accepted_at)
select distinct on (p.org_id) p.id, p.org_id, true, 1, now() from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
insert into public.training_consents (org_id, project_id, collect, terms_version)
select org_id, project_id, true, 1 from public.project_training_settings where org_id in (select org_a from ctx union select org_b from ctx);
