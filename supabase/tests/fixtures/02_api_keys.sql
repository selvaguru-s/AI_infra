insert into public.api_keys (org_id, project_id, name, prefix, secret_hash)
select p.org_id, p.id, 'fixture-key', 'gw_live_fx00', encode(extensions.digest('fixture-' || p.org_id::text, 'sha256'), 'hex')
from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx);
