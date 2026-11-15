insert into public.org_invites (org_id, email, role)
select org_a, 'fixture-a@t.test', 'developer' from ctx union all select org_b, 'fixture-b@t.test', 'developer' from ctx;
