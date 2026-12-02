-- Post-Phase-4 M4 test: tool allow and deny lists on tool_abuse. Validation, the merge (never weaker than the baseline), the effective policy. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b6a01', 'tl-owner@t.test'), ('00000000-0000-0000-0000-0000000b6a02', 'tl-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b6a03', 'tl-dev@t.test'), ('00000000-0000-0000-0000-0000000b6a04', 'tl-analyst@t.test'), ('00000000-0000-0000-0000-0000000b6a05', 'tl-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b6a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b6a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b6a02', '00000000-0000-0000-0000-0000000b6a03', '00000000-0000-0000-0000-0000000b6a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b6a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b6a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b6a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'tl-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'tl-other-proj') returning id as oproj \gset
insert into public.projects (org_id, name) values (:'org', 'tl-proj-2') returning id as proj2 \gset

-- ---- validation
select pg_temp.check(private.security_policy_problem(p::jsonb) is null, 'accepted: ' || p) from (values
  ('{"guardrails":{"tool_abuse":{"mode":"block","allow":["search","read_file"],"deny":["send_email"]}}}'), ('{"guardrails":{"tool_abuse":{"mode":"flag","deny":["a.b:c-d_e"]}}}'),
  ('{"guardrails":{"tool_abuse":{"mode":"block","stage":"out"}}}')) x(p);
select pg_temp.check(private.security_policy_problem(p::jsonb) is not null, 'refused: ' || p) from (values
  ('{"guardrails":{"tool_abuse":{"mode":"block","allow":[]}}}'), ('{"guardrails":{"tool_abuse":{"mode":"block","deny":"send_email"}}}'), ('{"guardrails":{"tool_abuse":{"mode":"block","deny":[5]}}}'),
  ('{"guardrails":{"tool_abuse":{"mode":"block","deny":["has space"]}}}'), ('{"guardrails":{"tool_abuse":{"mode":"block","deny":["(no tools)"]}}}'), ('{"guardrails":{"tool_abuse":{"mode":"block","deny":[""]}}}'),
  ('{"guardrails":{"pii":{"mode":"flag","deny":["x"]}}}'), ('{"guardrails":{"tool_abuse":{"mode":"block","allow":["a"],"other":1}}}')) x(p);
select pg_temp.check(private.security_policy_problem((select jsonb_build_object('guardrails', jsonb_build_object('tool_abuse', jsonb_build_object('mode', 'block', 'deny',
  (select jsonb_agg('t' || i) from generate_series(1, 41) i))))) ) is not null, 'more than 40 names is refused');
select pg_temp.check(private.security_policy_problem((select jsonb_build_object('guardrails', jsonb_build_object('tool_abuse', jsonb_build_object('mode', 'block', 'deny',
  (select jsonb_agg('t' || i) from generate_series(1, 40) i))))) ) is null, '40 names fit');

-- ---- the merge: never weaker than the baseline
create function pg_temp.ta(o text, p text) returns jsonb language sql as $$ select private.merge_security_policy(o::jsonb, p::jsonb) -> 'guardrails' -> 'tool_abuse' $$;
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"block"}}}', '{}') = '{"mode":"block","fail":"open","stage":"out"}', 'no lists: the entry is unchanged');
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"block","deny":["a","b"]}}}', '{"guardrails":{"tool_abuse":{"mode":"flag","deny":["b","c"]}}}') -> 'deny' = '["a","b","c"]', 'deny: the union, baseline first');
select pg_temp.check(pg_temp.ta('{}', '{"guardrails":{"tool_abuse":{"mode":"flag","deny":["x"]}}}') -> 'deny' = '["x"]', 'deny: a project alone');
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"block","allow":["a","b","c"]}}}', '{}') -> 'allow' = '["a","b","c"]', 'allow: the baseline alone');
select pg_temp.check(pg_temp.ta('{}', '{"guardrails":{"tool_abuse":{"mode":"flag","allow":["a"]}}}') -> 'allow' = '["a"]', 'allow: a project alone');
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"block","allow":["a","b","c"]}}}', '{"guardrails":{"tool_abuse":{"mode":"flag","allow":["c","a","z"]}}}') -> 'allow' = '["a","c"]', 'allow: the intersection (a project can only narrow, never add z)');
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"block","allow":["a"]}}}', '{"guardrails":{"tool_abuse":{"mode":"flag","allow":["z"]}}}') -> 'allow' = '["(no tools)"]', 'allow: no overlap means NO tool is allowed (not "any")');
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"block","allow":["a"],"deny":["a"]}}}', '{}') ->> 'mode' = 'block', 'deny and allow may overlap (the gateway lets deny win)');
select pg_temp.check(pg_temp.ta('{"guardrails":{"tool_abuse":{"mode":"off","deny":["a"],"allow":["a"]}}}', '{"guardrails":{"tool_abuse":{"mode":"flag"}}}') = '{"mode":"flag","fail":"open","stage":"out"}', 'a guardrail that is OFF contributes no lists');
select pg_temp.check(private.merge_security_policy('{"guardrails":{"tool_abuse":{"mode":"off","deny":["a"]}}}', '{}') is null, 'off and nothing else: no policy');
select pg_temp.check(private.merge_security_policy('{"guardrails":{"pii":{"mode":"flag"}}}', '{}') = private.merge_security_policy_base('{"guardrails":{"pii":{"mode":"flag"}}}', '{}'), 'without tool_abuse the merge is exactly the old one');
select pg_temp.check((private.merge_security_policy('{"guardrails":{"tool_abuse":{"mode":"block","deny":["a"]},"pii":{"mode":"mask"}}}', '{"streaming":{"hold_back":true}}') -> 'streaming' ->> 'hold_back') = 'true', 'the rest of the merge is unchanged');

-- ---- stored and read back as the effective policy (what the gateway reads)
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"tool_abuse":{"mode":"block","allow":["search","read_file","write_file"],"deny":["send_email"]}}}');
select public.set_project_security_policy(:'proj', '{"guardrails":{"tool_abuse":{"mode":"flag","allow":["search","delete_all"],"deny":["pay"]}}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'tool_abuse' = '{"mode":"block","fail":"open","stage":"out","allow":["search"],"deny":["send_email","pay"]}'::jsonb from public.projects p where p.id = :'proj'),
  'the project''s effective policy: mode and lists merged, never weaker');
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'tool_abuse' -> 'allow' = '["search","read_file","write_file"]'::jsonb from public.projects p where p.id = :'proj2'), 'another project gets the baseline''s lists');
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'oproj') is null, 'another org has nothing');

-- ---- who may write
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a03');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', '{"guardrails":{"tool_abuse":{"mode":"block","deny":["x"]}}}')$q$, 'a developer cannot change the lists');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a05');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'proj' || $q$', '{"guardrails":{"tool_abuse":{"mode":"block","deny":["x"]}}}')$q$, 'another org''s owner cannot');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'oproj' || $q$', '{"guardrails":{"tool_abuse":{"mode":"block","allow":[]}}}')$q$, 'an empty list is refused with a clear error', '22023');
select pg_temp.reset();

-- ---- cleanup
delete from public.orgs where id = :'org';
do $$ begin raise notice 'SECURITY TOOL LISTS M4 TESTS PASSED'; end $$;
rollback;
