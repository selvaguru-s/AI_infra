-- Module F14 test: the shadow test's results, numbers and controls. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005700a1', 'sh-owner@t.test'), ('00000000-0000-0000-0000-0000005700b1', 'sh-other@t.test'), ('00000000-0000-0000-0000-0000005700c1', 'sh-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005700c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005700a1' \gset
insert into public.projects (org_id, name) values (:'org', 'sh-proj') returning id as proj \gset
insert into public.tunable_base_models (hf_repo, display_name, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('sh-test/Ok-1B', 'SH Ok 1B', 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled order by public_name limit 1 \gset
insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, status, train_price_usd, input_price_per_1m, output_price_per_1m, charged_micro)
  values (:'org', :'proj', 'sh-live', 'd', 1, 10, :'b_ok', 'sh-test/Ok-1B', 'SH', :'src', 'cheaper', 'live', 1, 1, 1, 0) returning id as live \gset
insert into public.own_model_requests (org_id, project_id, name, dataset_name, dataset_version, train_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, status)
  values (:'org', :'proj', 'sh-req', 'd', 1, 10, :'b_ok', 'sh-test/Ok-1B', 'SH', :'src', 'cheaper', 'requested') returning id as req \gset

select pg_temp.check((select shadow_enabled and shadow_rate = 0.02 and shadow_daily_cap = 100 and shadow_cursor is null from public.own_model_requests where id = :'live'), 'defaults: on, 2%, 100 a day, no cursor');
-- results: 3 wins, 2 ties, 1 loss, 1 own-model error, 1 judge error; 4 of them today, the rest yesterday
insert into public.own_model_shadow_results (org_id, request_id, sample_request_id, question, original_answer, own_answer, score, verdict, own_cost_usd, judge_cost_usd, created_at) values
  (:'org', :'live', 's1', 'q1', 'o1', 'a1', 0.9, 'win', 0.001, 0.002, now()), (:'org', :'live', 's2', 'q2', 'o2', 'a2', 0.9, 'win', 0.001, 0.002, now()),
  (:'org', :'live', 's3', 'q3', 'o3', 'a3', 0.8, 'win', 0.001, 0.002, now() - interval '30 hours'), (:'org', :'live', 's4', 'q4', 'o4', 'a4', 0.7, 'tie', 0, 0.002, now()),
  (:'org', :'live', 's5', 'q5', 'o5', 'a5', 0.7, 'tie', 0, 0.002, now() - interval '30 hours'), (:'org', :'live', 's6', 'q6', 'o6', 'a6', 0.2, 'loss', 0, 0.002, now() - interval '30 hours');
insert into public.own_model_shadow_results (org_id, request_id, sample_request_id, question, original_answer, error, own_cost_usd, created_at) values (:'org', :'live', 's7', 'q7', 'o7', 'the server is down', 0, now());
insert into public.own_model_shadow_results (org_id, request_id, sample_request_id, question, original_answer, own_answer, judge_error, created_at) values (:'org', :'live', 's8', 'q8', 'o8', 'a8', 'unusable reply', now() - interval '30 hours');
select pg_temp.check((select (g ->> 'judged')::int = 6 and (g ->> 'wins')::int = 3 and (g ->> 'ties')::int = 2 and (g ->> 'losses')::int = 1 and (g ->> 'errors')::int = 2 and (g ->> 'today')::int = 4
                             and (g ->> 'cost_usd')::numeric = 0.015 and (g ->> 'avg_score')::numeric = 0.700 and (g ->> 'active')::boolean and (g ->> 'daily_cap')::int = 100 and g ->> 'source_model' = :'src'
                        from (select private.own_model_shadow_calc(:'live') g) x), 'the numbers: verdicts, errors apart, today (UTC) against the cap, cost, average, active');
select pg_temp.check((select (g ->> 'judged')::int = 0 and (g ->> 'active')::boolean is false and g ->> 'since' is null from (select private.own_model_shadow_calc(:'req') g) x), 'a request that is not delivered or live is not active and has no results');

-- uniqueness
select pg_temp.denied(format($f$insert into public.own_model_shadow_results (org_id, request_id, sample_request_id) values (%L, %L, 's1')$f$, :'org', :'live'), 'one sample is replayed once per own model', '23505');

-- who reads
select pg_temp.as_user('00000000-0000-0000-0000-0000005700a1');
select pg_temp.check((select count(*) = 8 from public.own_model_shadow_results where request_id = :'live') and (select (public.own_model_shadow(:'live') ->> 'judged')::int = 6), 'a member reads the rows and the summary');
select pg_temp.denied(format($f$insert into public.own_model_shadow_results (org_id, request_id, sample_request_id) values (%L, %L, 'x')$f$, :'org', :'live'), 'a member cannot write results');
select pg_temp.denied(format($f$update public.own_model_requests set shadow_daily_cap = 5000 where id = %L$f$, :'live'), 'a member cannot change the cap directly');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, true, 0.5, 50)$f$, :'live'), 'a member cannot use the operator control');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005700b1');
select pg_temp.check((select count(*) = 0 from public.own_model_shadow_results where request_id = :'live'), 'another org sees no rows');
select pg_temp.denied(format($f$select public.own_model_shadow(%L)$f$, :'live'), 'another org cannot read the summary');
reset role;

-- the operator's control
select set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000005700c1', 'role', 'authenticated', 'aal', 'aal2')::text, true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000005700c1', true);
select pg_temp.check((select not shadow_enabled and shadow_rate = 0.1 and shadow_daily_cap = 20 from public.platform_set_own_model_shadow(:'live', false, 0.1, 20)), 'the operator switches it off and sets 10% and 20 a day');
select pg_temp.check((select (g ->> 'active')::boolean is false and (g ->> 'rate')::numeric = 0.1 from (select private.own_model_shadow_calc(:'live') g) x), 'and the summary follows');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, true, 0, 50)$f$, :'live'), 'a rate of 0 is refused', '22023');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, true, 1.5, 50)$f$, :'live'), 'a rate above 1 is refused', '22023');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, true, 0.5, 0)$f$, :'live'), 'a cap of 0 is refused', '22023');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, true, 0.5, 5001)$f$, :'live'), 'a cap above 5000 is refused', '22023');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, true, 0.5, 50)$f$, :'req'), 'a request that is only requested has nothing to shadow', 'P0001');
select pg_temp.denied(format($f$select public.platform_set_own_model_shadow(%L, null, 0.5, 50)$f$, :'live'), 'on or off must be said', '22023');
select pg_temp.check((select (g -> 'shadow' ->> 'judged')::int = 6 and (g -> 'shadow' ->> 'rate')::numeric = 0.1 from (select public.platform_get_own_model(:'live') g) x), 'the operator page gets the shadow numbers');
do $$ begin raise notice 'F14 SHADOW TESTS PASSED'; end $$;
rollback;
