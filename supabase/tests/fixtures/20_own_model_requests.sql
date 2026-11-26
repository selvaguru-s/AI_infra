insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal)
select distinct on (p.org_id) p.org_id, p.id, 'fixture-model', 'fixture-dataset', 1, 100, (select id from public.tunable_base_models order by hf_repo limit 1), 'a/b', 'A B', 'gpt-5-mini', 'cheaper'
  from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
insert into public.own_model_events (request_id, org_id, to_status, actor_kind) select id, org_id, 'requested', 'customer' from public.own_model_requests where name = 'fixture-model';
