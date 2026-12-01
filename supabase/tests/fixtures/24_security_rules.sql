insert into public.security_rules (org_id, project_id, kind, name, config)
select o.org_id, null, 'keywords', 'fixture rule', '{"words":["fixture-topic"],"stage":"both","action":"flag"}'::jsonb from (select org_a as org_id from ctx union select org_b from ctx) o;
