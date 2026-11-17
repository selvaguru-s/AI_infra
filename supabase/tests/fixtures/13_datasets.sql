insert into public.datasets (org_id, project_id, name)
select distinct on (p.org_id) p.org_id, p.id, 'fixture-dataset' from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer)
select org_id, id, '[{"role":"user","content":"hi"}]'::jsonb, 'hello' from public.datasets where name = 'fixture-dataset' and org_id in (select org_a from ctx union select org_b from ctx);
