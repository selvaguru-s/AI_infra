insert into public.security_suppressions (org_id, guardrail, label, chunk_hash)
select o.org_id, 'injection', 'injection.user', md5('fixture-' || o.org_id::text) from (select org_a as org_id from ctx union select org_b from ctx) o;
