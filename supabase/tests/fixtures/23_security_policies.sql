insert into public.org_security_policies (org_id, policy)
select org_id, '{"guardrails":{"pii":{"mode":"flag"}}}'::jsonb from (select org_a as org_id from ctx union select org_b from ctx) o;
insert into public.project_security_policies (project_id, org_id, policy)
select distinct on (p.org_id) p.id, p.org_id, '{"guardrails":{"harm":{"mode":"flag"}}}'::jsonb from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx) order by p.org_id, p.created_at;
