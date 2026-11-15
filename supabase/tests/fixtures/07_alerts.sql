insert into public.alert_channels (org_id, type, name, target)
select org_a, 'webhook', 'fixture-hook', 'https://example.com/a' from ctx union all select org_b, 'webhook', 'fixture-hook', 'https://example.com/b' from ctx;
insert into public.alerts (org_id, rule_id, type, severity, title)
select r.org_id, r.id, r.type, 'info', 'fixture alert' from public.alert_rules r where r.org_id in (select org_a from ctx union select org_b from ctx) and r.type = 'latency';
insert into public.alert_deliveries (alert_id, channel_id, org_id, event)
select a.id, c.id, a.org_id, 'fired' from public.alerts a join public.alert_channels c on c.org_id = a.org_id where a.title = 'fixture alert';
