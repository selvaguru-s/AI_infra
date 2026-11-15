insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd)
select org_a, 'customer', 'fixture-a', 10 from ctx union all select org_b, 'customer', 'fixture-b', 10 from ctx;
