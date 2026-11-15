insert into public.requests (request_id, created_at, org_id, project_id, key_id, key_prefix, api, status)
select 'fx_' || p.id::text, now(), p.org_id, p.id, k.id, k.prefix, 'chat', 200
from public.projects p join public.api_keys k on k.project_id = p.id
where p.org_id in (select org_a from ctx union select org_b from ctx);
