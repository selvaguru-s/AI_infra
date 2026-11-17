-- Module 2.5 test: alert rules, channels, alerts, deliveries. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.reset() returns void language plpgsql as $$ begin execute 'reset role'; end $$;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;
create function pg_temp.denied(q text, msg text, state text default '42501') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-0000000000e1','o@t.test'),('00000000-0000-0000-0000-0000000000e2','dev@t.test'),('00000000-0000-0000-0000-0000000000e3','bill@t.test'),
 ('00000000-0000-0000-0000-0000000000e4','adm@t.test'),('00000000-0000-0000-0000-0000000000e5','ana@t.test'),('00000000-0000-0000-0000-0000000000e9','other@t.test');
select org_id as org from public.org_members where user_id='00000000-0000-0000-0000-0000000000e1' \gset
select org_id as other_org from public.org_members where user_id='00000000-0000-0000-0000-0000000000e9' \gset
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000e2','00000000-0000-0000-0000-0000000000e3','00000000-0000-0000-0000-0000000000e4','00000000-0000-0000-0000-0000000000e5'));
insert into public.org_members values (:'org','00000000-0000-0000-0000-0000000000e2','developer'),(:'org','00000000-0000-0000-0000-0000000000e3','billing'),
  (:'org','00000000-0000-0000-0000-0000000000e4','admin'),(:'org','00000000-0000-0000-0000-0000000000e5','analyst');

-- defaults: every org starts with the four default rules (the signup trigger created the org)
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org') = 5 and (select count(distinct type) from public.alert_rules where org_id = :'org') = 5, 'a new org has the 5 default rules (incl. provider outage)');
select pg_temp.check((select params -> 'thresholds' from public.alert_rules where org_id = :'org' and type = 'budget') = '[50,80,100]'::jsonb, 'budget defaults: 50/80/100 %');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
insert into public.alert_channels (org_id, type, name, target, created_by) values (:'org', 'webhook', 'ops hook', 'https://example.com/hook', '00000000-0000-0000-0000-0000000000e1');
insert into public.alert_channels (org_id, type, name, target, created_by) values (:'org', 'email', 'oncall', 'oncall@example.com', '00000000-0000-0000-0000-0000000000e1');
insert into public.alert_channels (org_id, type, name, target, created_by) values (:'org', 'slack', 'slack', 'https://hooks.slack.com/services/T/B/X', '00000000-0000-0000-0000-0000000000e1');
select pg_temp.check((select length(secret) from public.alert_channels where name = 'ops hook') = 48, 'every channel gets a generated signing secret');
select pg_temp.denied(format($f$insert into public.alert_channels (org_id, type, name, target, created_by) values (%L, 'slack', 'bad', 'https://evil.example.com/x', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'a Slack channel must be a hooks.slack.com URL', '23514');
select pg_temp.denied(format($f$insert into public.alert_channels (org_id, type, name, target, created_by) values (%L, 'email', 'bad', 'not-an-email', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'an email channel must be an email address', '23514');
select pg_temp.denied(format($f$insert into public.alert_channels (org_id, type, name, target, created_by) values (%L, 'webhook', 'bad', 'ftp://x', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'a webhook must be http(s)', '23514');
select pg_temp.denied(format($f$insert into public.alert_channels (org_id, type, name, target, created_by) values (%L, 'webhook', 'forged', 'https://example.com/z', '00000000-0000-0000-0000-0000000000e2')$f$, :'org'), 'created_by cannot be forged');
select id as ch1 from public.alert_channels where name = 'ops hook' \gset

-- provider_outage rules (module 2.7)
insert into public.alert_rules (org_id, name, type, params, created_by) values (:'org', 'openai down', 'provider_outage', '{"min_status":"degraded","provider":"openai"}', '00000000-0000-0000-0000-0000000000e1');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'provider_outage', '{"min_status":"meh"}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'provider_outage min_status must be outage or degraded', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'provider_outage', '{"provider":"Bad Name!"}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'provider id is validated', '22023');
insert into public.alert_rules (org_id, name, type, params, created_by) values (:'org', 'quality fell', 'quality_drop', '{"drop":0.05,"window_days":7,"min_scores":30,"model":"gpt-5-mini"}', '00000000-0000-0000-0000-0000000000e1');
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org' and type = 'quality_drop') = 1, 'a quality_drop rule can be created (Module 3.10b)');
delete from public.alert_rules where org_id = :'org' and type = 'quality_drop'; -- keep the later row counts as they were
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'quality_drop', '{"drop":0,"window_days":7,"min_scores":30}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'quality_drop: the drop must be between 0.01 and 1', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'quality_drop', '{"drop":0.05,"window_days":60,"min_scores":30}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'quality_drop: the window is 1 to 30 days', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'quality_drop', '{"drop":0.05,"window_days":7}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'quality_drop: min_scores is required', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'quality_drop', '{"drop":0.05,"window_days":7,"min_scores":30,"model":"Bad Model!"}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'quality_drop: the model name is validated', '22023');
delete from public.alert_rules where name = 'openai down';

-- rules: validation
insert into public.alert_rules (org_id, name, type, params, channel_ids, created_by) values (:'org', 'my errors', 'error_rate', '{"threshold_pct":2,"window_minutes":3,"min_requests":10}', array[:'ch1'::uuid], '00000000-0000-0000-0000-0000000000e1');
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org') = 6, 'owner creates a rule with a channel');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'error_rate', '{"threshold_pct":500,"window_minutes":3,"min_requests":10}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'out-of-range threshold refused', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'budget', '{"thresholds":[]}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'budget rule needs thresholds', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'latency', '{}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'latency rule needs its parameters', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'whatever', '{}', '00000000-0000-0000-0000-0000000000e1')$f$, :'org'), 'unknown rule type refused', '23514');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, channel_ids, created_by) values (%L, 'x', 'budget', '{"thresholds":[80]}', array[%L::uuid], '00000000-0000-0000-0000-0000000000e1')$f$, :'org', gen_random_uuid()), 'a channel of another org (or unknown) cannot be attached', '22023');
update public.alert_rules set params = '{"thresholds":[90]}' where org_id = :'org' and type = 'budget';
select pg_temp.check((select params from public.alert_rules where org_id = :'org' and type = 'budget') = '{"thresholds":[90]}'::jsonb and (select updated_at > created_at from public.alert_rules where org_id = :'org' and type = 'budget'), 'owner edits a rule');
select pg_temp.denied($$update public.alert_rules set org_id = gen_random_uuid()$$, 'a rule cannot be moved to another org', '42501');
select pg_temp.reset();

-- who can see what
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e4');
select pg_temp.check((select count(*) from public.alert_channels) = 3, 'admin reads channels');
update public.alert_rules set enabled = false where name = 'my errors';
select pg_temp.check((select enabled from public.alert_rules where name = 'my errors') = false, 'admin edits rules');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
select pg_temp.check((select count(*) from public.alert_rules) = 6, 'developer reads rules');
select pg_temp.check((select count(*) from public.alert_channels) = 0, 'developer cannot read channels (they hold webhook URLs and secrets)');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'budget', '{"thresholds":[80]}', '00000000-0000-0000-0000-0000000000e2')$f$, :'org'), 'developer cannot create rules');
update public.alert_rules set enabled = false;
delete from public.alert_rules;
select pg_temp.reset();
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org') = 6 and (select count(*) from public.alert_rules where org_id = :'org' and enabled) = 5, 'developer update/delete changed nothing');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e5');
select pg_temp.check((select count(*) from public.alert_rules) = 6, 'analyst reads rules');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e3');
select pg_temp.check((select count(*) from public.alert_rules) = 0 and (select count(*) from public.alerts) = 0, 'billing sees neither rules nor alerts');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e9');
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org') = 0 and (select count(*) from public.alert_channels where org_id = :'org') = 0, 'another org sees none of it');
select pg_temp.reset();

-- alerts and deliveries: written by the worker only
select id as rule from public.alert_rules where org_id = :'org' and type = 'latency' \gset
insert into public.alerts (org_id, rule_id, type, severity, title, dedupe_key) values (:'org', :'rule', 'latency', 'warning', 'p95 high', '');
select pg_temp.denied(format($f$insert into public.alerts (org_id, rule_id, type, severity, title, dedupe_key) values (%L, %L, 'latency', 'warning', 'again', '')$f$, :'org', :'rule'), 'only one OPEN alert per rule and key', '23505');
update public.alerts set resolved_at = now() where org_id = :'org' and title = 'p95 high';
insert into public.alerts (org_id, rule_id, type, severity, title, dedupe_key) values (:'org', :'rule', 'latency', 'warning', 'p95 high again', '');
select pg_temp.check((select count(*) from public.alerts where org_id = :'org') = 2, 'after resolving, the next incident opens a new alert');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e2');
select pg_temp.check((select count(*) from public.alerts) = 2, 'developer reads alerts');
select pg_temp.denied(format($f$insert into public.alerts (org_id, rule_id, type, severity, title) values (%L, %L, 'latency', 'info', 'forged')$f$, :'org', :'rule'), 'users cannot create alerts');
select pg_temp.denied($$update public.alerts set resolved_at = now()$$, 'users cannot update alerts (no grant)');
select pg_temp.denied($$insert into public.alert_deliveries (alert_id, channel_id, org_id, event) select a.id, c.id, a.org_id, 'fired' from public.alerts a, public.alert_channels c limit 1$$, 'users cannot create deliveries');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.alerts where org_id = :'org' and resolved_at is null) = 1, 'the open alert is untouched');

-- deleting a rule / channel cleans up
delete from public.alert_channels where id = :'ch1';
select pg_temp.check((select count(*) from public.alert_deliveries where channel_id = :'ch1') = 0, 'deleting a channel removes its deliveries');
rollback;
\echo ALERTS 2.5 TESTS PASSED
