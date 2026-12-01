insert into public.security_labels (org_id, request_id, guardrail, finding, source, stage, action, score, verdict)
select o.org_id, 'req-fixture', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed' from (select org_a as org_id from ctx union select org_b from ctx) o;
