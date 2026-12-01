-- Phase 4 G14 test: the routing policy (no_training, regions). Validation, the merge (never weaker than the baseline), the effective policy (what the gateway reads). One transaction, rolled back.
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
create function pg_temp.merge(o text, p text) returns jsonb language sql as $$ select private.merge_security_policy(o::jsonb, p::jsonb) $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b5a01', 'sg-owner@t.test'), ('00000000-0000-0000-0000-0000000b5a02', 'sg-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b5a03', 'sg-dev@t.test'), ('00000000-0000-0000-0000-0000000b5a04', 'sg-analyst@t.test'), ('00000000-0000-0000-0000-0000000b5a05', 'sg-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b5a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b5a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b5a02', '00000000-0000-0000-0000-0000000b5a03', '00000000-0000-0000-0000-0000000b5a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b5a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b5a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b5a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'sg-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'sg-other-proj') returning id as oproj \gset
insert into public.projects (org_id, name) values (:'org', 'sg-proj-2') returning id as proj2 \gset

-- ---- validation
select pg_temp.check(private.security_policy_problem(p::jsonb) is null, 'accepted: ' || p) from (values
  ('{"routing":{"no_training":true}}'), ('{"routing":{"regions":["eu"]}}'), ('{"routing":{"no_training":false,"regions":["eu","us","global","eu-west-1"]}}'),
  ('{"guardrails":{"pii":{"mode":"flag"}},"routing":{"no_training":true},"streaming":{"hold_back":true}}'), ('{"routing":{}}')) x(p);
select pg_temp.check(private.security_policy_problem(p::jsonb) is not null, 'refused: ' || p) from (values
  ('{"routing":[]}'), ('{"routing":"eu"}'), ('{"routing":{"other":1}}'), ('{"routing":{"no_training":"yes"}}'), ('{"routing":{"regions":"eu"}}'),
  ('{"routing":{"regions":[]}}'), ('{"routing":{"regions":[5]}}'), ('{"routing":{"regions":["EU"]}}'), ('{"routing":{"regions":["e"]}}'),
  ('{"routing":{"regions":["eu west"]}}'), ('{"routing":{"regions":["-eu"]}}'), ('{"routing":{"regions":["a1","a2","a3","a4","a5","a6","a7","a8","a9","b1","b2"]}}')) x(p);
select pg_temp.check(private.security_policy_problem('{"other":1}') is not null and private.security_policy_problem('{"guardrails":{"nope":{}}}') is not null, 'the older checks still apply');

-- ---- the merge: never weaker than the baseline
create function pg_temp.mr(o text, p text) returns jsonb language sql as $$ select private.merge_routing(o::jsonb, p::jsonb) $$;
select pg_temp.check(pg_temp.mr('{}', '{}') is null and pg_temp.mr(null, null) is null and pg_temp.mr('{"routing":{}}', '{"routing":{"no_training":false}}') is null, 'nothing set: no routing policy');
select pg_temp.check(pg_temp.mr('{"routing":{"no_training":true}}', '{}') = '{"no_training":true}', 'baseline only');
select pg_temp.check(pg_temp.mr('{}', '{"routing":{"no_training":true}}') = '{"no_training":true}', 'project only');
select pg_temp.check(pg_temp.mr('{"routing":{"no_training":true}}', '{"routing":{"no_training":false}}') = '{"no_training":true}', 'a project cannot switch the baseline''s no_training off');
select pg_temp.check(pg_temp.mr('{"routing":{"regions":["eu","us"]}}', '{}') = '{"regions":["eu","us"]}', 'regions: the baseline''s list');
select pg_temp.check(pg_temp.mr('{}', '{"routing":{"regions":["eu"]}}') = '{"regions":["eu"]}', 'regions: a project can set its own list');
select pg_temp.check(pg_temp.mr('{"routing":{"regions":["eu","us"]}}', '{"routing":{"regions":["us","eu"]}}') = '{"regions":["eu","us"]}', 'regions: both lists, the intersection (in the baseline''s order)');
select pg_temp.check(pg_temp.mr('{"routing":{"regions":["eu"]}}', '{"routing":{"regions":["eu","us","global"]}}') = '{"regions":["eu"]}', 'regions: a project cannot widen the baseline');
select pg_temp.check(pg_temp.mr('{"routing":{"regions":["eu"]}}', '{"routing":{"regions":["us"]}}') = '{"regions":[]}', 'regions: no overlap means nothing is allowed (an empty list, not "any")');
select pg_temp.check(pg_temp.mr('{"routing":{"no_training":true,"regions":["eu"]}}', '{"routing":{"regions":["eu"]}}') = '{"no_training":true,"regions":["eu"]}', 'both parts together');

-- ---- stored and read back as the effective policy (what the gateway reads)
select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a01');
select public.set_org_security_policy(:'org', '{"routing":{"no_training":true,"regions":["eu","us"]}}');
select public.set_project_security_policy(:'proj', '{"routing":{"regions":["eu","global"]}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy = '{"v":1,"guardrails":{},"routing":{"no_training":true,"regions":["eu"]}}'::jsonb from public.projects p where p.id = :'proj'), 'routing alone is a policy; the project narrowed the baseline to eu');
select pg_temp.check((select p.effective_security_policy -> 'routing' = '{"no_training":true,"regions":["eu","us"]}'::jsonb from public.projects p where p.id = :'proj2'), 'another project gets the baseline''s routing');
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'oproj') is null, 'another org has no policy');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"pii":{"mode":"flag"}},"routing":{"no_training":true}}');
select public.set_project_security_policy(:'proj', '{"routing":{"no_training":false}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'pii' ->> 'mode' = 'flag' and p.effective_security_policy -> 'routing' = '{"no_training":true}'::jsonb from public.projects p where p.id = :'proj'), 'guardrails and routing together; a project that switches no_training off still gets the baseline''s');
select public.save_security_rule(:'org', null, null, 'r', true, '{"words":["xx"],"stage":"in","action":"flag"}') from (select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a01')) x;
select pg_temp.reset();
select pg_temp.check((select jsonb_array_length(p.effective_security_policy -> 'rules') = 1 and p.effective_security_policy ? 'routing' from public.projects p where p.id = :'proj'), 'rules, guardrails and routing all arrive together');

-- ---- who may write (the existing functions)
select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a03');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', '{"routing":{"no_training":false}}')$q$, 'a developer cannot change the routing policy');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b5a05');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'proj' || $q$', '{"routing":{"no_training":false}}')$q$, 'another org''s owner cannot');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'oproj' || $q$', '{"routing":{"regions":[]}}')$q$, 'an empty regions list is refused with a clear error', '22023');
select pg_temp.reset();

-- ---- cleanup
delete from public.orgs where id = :'org';
do $$ begin raise notice 'SECURITY ROUTING G14 TESTS PASSED'; end $$;
rollback;
