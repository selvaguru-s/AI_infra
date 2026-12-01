insert into public.security_judge_settings (org_id, enabled, daily_budget_usd) select org_a, false, 1 from ctx union select org_b, false, 1 from ctx;
