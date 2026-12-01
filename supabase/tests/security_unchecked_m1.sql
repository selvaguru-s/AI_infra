-- Post-Phase-4 M1 test: the security_unchecked alert rule. Validation, who may create it, the rule is scoped to its organization. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b9a01', 'su-owner@t.test'), ('00000000-0000-0000-0000-0000000b9a03', 'su-dev@t.test'), ('00000000-0000-0000-0000-0000000b9a05', 'su-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b9a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b9a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id = '00000000-0000-0000-0000-0000000b9a03');
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b9a03', 'developer');
insert into public.projects (org_id, name) values (:'org', 'su-proj') returning id as proj \gset
insert into public.alert_channels (org_id, type, name, target) values (:'org', 'email', 'su-mail', 'ops@example.com') returning id as chan \gset

-- ---- validation (the same function checks every rule type: the older types still work)
select pg_temp.as_user('00000000-0000-0000-0000-0000000b9a01');
insert into public.alert_rules (org_id, name, type, params, created_by) values (:'org', 'refusals spike', 'security_unchecked', '{"max_unchecked_pct":10,"window_minutes":15,"min_requests":10}', '00000000-0000-0000-0000-0000000b9a01') returning id as r1 \gset
insert into public.alert_rules (org_id, project_id, name, type, params, channel_ids, created_by) values (:'org', :'proj', 'project spike', 'security_unchecked', '{"max_unchecked_pct":1,"window_minutes":5,"min_requests":1}', array[:'chan'::uuid], '00000000-0000-0000-0000-0000000b9a01') returning id as r2 \gset
insert into public.alert_rules (org_id, name, type, params, created_by) values (:'org', 'edge', 'security_unchecked', '{"max_unchecked_pct":100,"window_minutes":240,"min_requests":1000000}', '00000000-0000-0000-0000-0000000b9a01');
insert into public.alert_rules (org_id, name, type, params, created_by) values (:'org', 'spike kind still fine', 'security_spike', '{"multiplier":5,"min_blocked":10,"window_minutes":60}', '00000000-0000-0000-0000-0000000b9a01');
insert into public.alert_rules (org_id, name, type, params, created_by) values (:'org', 'old kind still fine', 'spend_anomaly', '{"multiplier":3,"min_hourly_usd":0.5}', '00000000-0000-0000-0000-0000000b9a01');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org' and type = 'security_unchecked') = 3, 'an owner creates security_unchecked rules (org-wide, project-scoped, at the limits)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b9a01');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'security_unchecked', %L, '00000000-0000-0000-0000-0000000b9a01')$f$, :'org', p), 'refused: ' || p, '22023')
from (values ('{}'), ('{"max_unchecked_pct":10,"window_minutes":15}'), ('{"max_unchecked_pct":10,"min_requests":10}'), ('{"window_minutes":15,"min_requests":10}'),
  ('{"max_unchecked_pct":0.5,"window_minutes":15,"min_requests":10}'), ('{"max_unchecked_pct":101,"window_minutes":15,"min_requests":10}'), ('{"max_unchecked_pct":10,"window_minutes":4,"min_requests":10}'),
  ('{"max_unchecked_pct":10,"window_minutes":241,"min_requests":10}'), ('{"max_unchecked_pct":10,"window_minutes":15,"min_requests":0}'), ('{"max_unchecked_pct":10,"window_minutes":15,"min_requests":1000001}')) x(p);
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, channel_ids, created_by) values (%L, 'x', 'security_unchecked', '{"max_unchecked_pct":10,"window_minutes":15,"min_requests":10}', array[%L::uuid], '00000000-0000-0000-0000-0000000b9a01')$f$, :'org', '00000000-0000-0000-0000-00000000dead'), 'a channel that is not this organization''s is refused', '22023');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'nonsense', '{}', '00000000-0000-0000-0000-0000000b9a01')$f$, :'org'), 'an unknown rule type is still refused', '23514');
update public.alert_rules set params = '{"max_unchecked_pct":50,"window_minutes":30,"min_requests":20}' where id = :'r1';
select pg_temp.denied(format($f$update public.alert_rules set params = '{"max_unchecked_pct":5}' where id = %L$f$, :'r1'), 'an edit is validated too', '22023');
select pg_temp.reset();
select pg_temp.check((select (params ->> 'max_unchecked_pct')::numeric = 50 from public.alert_rules where id = :'r1'), 'a valid edit is kept');

-- ---- who may create
select pg_temp.as_user('00000000-0000-0000-0000-0000000b9a03');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'security_unchecked', '{"max_unchecked_pct":10,"window_minutes":15,"min_requests":10}', '00000000-0000-0000-0000-0000000b9a03')$f$, :'org'), 'a developer cannot create an alert rule');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b9a05');
select pg_temp.denied(format($f$insert into public.alert_rules (org_id, name, type, params, created_by) values (%L, 'x', 'security_unchecked', '{"max_unchecked_pct":10,"window_minutes":15,"min_requests":10}', '00000000-0000-0000-0000-0000000b9a05')$f$, :'org'), 'another organization''s owner cannot create one here');
select pg_temp.check((select count(*) from public.alert_rules where org_id = :'org') = 0, 'and cannot read this organization''s rules');
select pg_temp.reset();

delete from public.orgs where id = :'org';
do $$ begin raise notice 'SECURITY UNCHECKED M1 TESTS PASSED'; end $$;
rollback;
