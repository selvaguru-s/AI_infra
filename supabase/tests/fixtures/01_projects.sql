-- Every tenant table needs fixture rows for BOTH orgs (orgs/org_members come from the signup trigger).
insert into public.projects (org_id, name) select org_a, 'fixture-a' from ctx;
insert into public.projects (org_id, name) select org_b, 'fixture-b' from ctx;
