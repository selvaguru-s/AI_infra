insert into public.own_model_exports (request_id, org_id, part, row_count) select id, org_id, 'train', 1 from public.own_model_requests where name = 'fixture-model';
