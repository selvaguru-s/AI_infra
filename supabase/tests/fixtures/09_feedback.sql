insert into public.feedback (org_id, project_id, request_id, rating, score, source, key_id, creator)
select k.org_id, k.project_id, 'req_' || substr(md5(k.id::text), 1, 24), 1, 1, 'api', k.id, 'key:' || k.id
from public.api_keys k where k.name = 'fixture-key' and k.org_id in (select org_a from ctx union select org_b from ctx);
