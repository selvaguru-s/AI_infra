-- Module 3.10a test: quality monitors (roles, column privileges, guards, claim, lease). One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003a00a1', 'qm-owner@t.test'), ('00000000-0000-0000-0000-0000003a00b1', 'qm-other@t.test'),
  ('00000000-0000-0000-0000-0000003a00a2', 'qm-analyst@t.test'), ('00000000-0000-0000-0000-0000003a00a3', 'qm-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003a00a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003a00b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000003a00a2', '00000000-0000-0000-0000-0000003a00a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000003a00a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000003a00a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'qm-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'qm-other-proj') returning id as other_proj \gset

-- a developer sets up a monitor
select pg_temp.as_user('00000000-0000-0000-0000-0000003a00a3');
insert into public.quality_monitors (org_id, project_id, name, rubric_text, model, tag, sample_rate, daily_budget_usd, status, scan_cursor, last_run_at)
  values (:'org', :'proj', 'support quality', 'Judge whether the answer is correct and polite.', 'gpt-5-mini', 'team=support', 0.05, 2.5, 'error', '2020-01-01', now()) returning id as mon \gset
select pg_temp.check((select sample_rate = 0.05 and daily_budget_usd = 2.5 and enabled and judge_model = 'gpt-5-mini' and rubric_kind = 'correctness' and seed > 0 from public.quality_monitors where id = :'mon'), 'defaults: enabled, correctness, judge gpt-5-mini; a seed is drawn');
select pg_temp.check((select status = 'ok' and last_run_at is null and scan_cursor > now() - interval '1 minute' and lease_until is null and created_by = '00000000-0000-0000-0000-0000003a00a3' from public.quality_monitors where id = :'mon'), 'a tenant cannot choose the run state: monitoring starts now (no back-fill)');
update public.quality_monitors set sample_rate = 0.1, enabled = false, name = 'renamed', agent = 'support-bot' where id = :'mon';
select pg_temp.check((select sample_rate = 0.1 and not enabled and name = 'renamed' and agent = 'support-bot' from public.quality_monitors where id = :'mon'), 'a developer can edit the configuration');
update public.quality_monitors set enabled = true where id = :'mon';

-- validation
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text, sample_rate) values (%L, %L, 'x', 'Judge whether the answer is correct.', 0)$f$, :'org', :'proj'), 'sample rate must be above 0', '23514');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text, sample_rate) values (%L, %L, 'x', 'Judge whether the answer is correct.', 1.5)$f$, :'org', :'proj'), 'and at most 1', '23514');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text, daily_budget_usd) values (%L, %L, 'x', 'Judge whether the answer is correct.', 0)$f$, :'org', :'proj'), 'the daily budget must be positive', '23514');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text, tag) values (%L, %L, 'x', 'Judge whether the answer is correct.', 'no-equals')$f$, :'org', :'proj'), 'a tag filter is key=value', '23514');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (%L, %L, 'x', 'short')$f$, :'org', :'proj'), 'the rubric needs real instructions', '23514');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text, judge_model) values (%L, %L, 'x', 'Judge whether the answer is correct.', 'Bad Model!')$f$, :'org', :'proj'), 'the judge model name is validated', '23514');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (%L, %L, 'x', 'Judge whether the answer is correct.')$f$, :'org', :'other_proj'), 'a monitor cannot live in another org''s project', '23514');
select pg_temp.denied(format($f$update public.quality_monitors set status = 'ok', status_note = 'x' where id = %L$f$, :'mon'), 'a tenant cannot write the run state (no column privilege)');
select pg_temp.denied(format($f$update public.quality_monitors set scan_cursor = '2020-01-01' where id = %L$f$, :'mon'), 'nor move the scan cursor');
select pg_temp.denied(format($f$update public.quality_monitors set lease_until = null where id = %L$f$, :'mon'), 'nor the lease');
select pg_temp.denied(format($f$update public.quality_monitors set project_id = %L where id = %L$f$, :'other_proj', :'mon'), 'nor move it to another project');
insert into public.quality_monitors (org_id, project_id, name, rubric_text) select :'org', :'proj', 'm' || g, 'Judge whether the answer is correct.' from generate_series(2, 5) g;
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (%L, %L, 'sixth', 'Judge whether the answer is correct.')$f$, :'org', :'proj'), 'at most 5 monitors per project', '23514');
delete from public.quality_monitors where project_id = :'proj' and name <> 'renamed';
reset role;

-- (the claim picks the oldest due monitor in the WHOLE database, so switch every other one off inside this rolled-back transaction)
update public.quality_monitors set enabled = false where id <> :'mon';
-- the worker (service role) claims a due monitor, exactly one worker at a time, and owns the run state
select pg_temp.check((select count(*) from public.monitor_claim('w1', 30, 300) where id = :'mon') = 1, 'a never-run monitor is claimable');
select pg_temp.check((select lease_until > now() from public.quality_monitors where id = :'mon'), 'claiming sets a lease');
select pg_temp.check((select count(*) from public.monitor_claim('w2', 30, 300) where id = :'mon') = 0, 'a leased monitor is not claimed by a second worker');
update public.quality_monitors set last_run_at = now(), lease_until = null, status = 'paused_budget', status_note = 'daily budget reached', scan_cursor = now() where id = :'mon';
select pg_temp.check((select count(*) from public.monitor_claim('w1', 30, 300) where id = :'mon') = 0, 'a monitor that just ran is not due yet');
update public.quality_monitors set last_run_at = now() - interval '1 minute' where id = :'mon';
select pg_temp.check((select count(*) from public.monitor_claim('w1', 30, 300) where id = :'mon') = 1, 'it is due again after the interval');
update public.quality_monitors set lease_until = now() - interval '1 second', enabled = false where id = :'mon';
select pg_temp.check((select count(*) from public.monitor_claim('w1', 30, 300) where id = :'mon') = 0, 'a disabled monitor is never claimed');
update public.quality_monitors set enabled = true where id = :'mon';
select pg_temp.check((select count(*) from public.monitor_claim('w1', 30, 300) where id = :'mon') = 1, 'an expired lease (a dead worker) can be taken over');

-- analysts read, never write; another org sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000003a00a2');
select pg_temp.check((select count(*) from public.quality_monitors where org_id = :'org') = 1, 'an analyst reads monitors');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (%L, %L, 'nope', 'Judge whether the answer is correct.')$f$, :'org', :'proj'), 'an analyst cannot add monitors');
update public.quality_monitors set enabled = false where id = :'mon';
reset role;
select pg_temp.check((select enabled from public.quality_monitors where id = :'mon'), 'an analyst''s edit changes nothing');
select pg_temp.as_user('00000000-0000-0000-0000-0000003a00b1');
select pg_temp.check((select count(*) from public.quality_monitors where org_id = :'org') = 0, 'another org sees none');
select pg_temp.denied(format($f$insert into public.quality_monitors (org_id, project_id, name, rubric_text) values (%L, %L, 'x', 'Judge whether the answer is correct.')$f$, :'org', :'proj'), 'another org cannot add monitors here');
reset role;
do $$ begin raise notice 'QUALITY MONITORS 3.10 TESTS PASSED'; end $$;
rollback;
