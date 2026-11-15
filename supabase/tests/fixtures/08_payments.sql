insert into public.payments (org_id, provider, provider_ref, amount_cents)
select org_a, 'dummy', 'fixture-a', 1000 from ctx union all select org_b, 'dummy', 'fixture-b', 1000 from ctx;
