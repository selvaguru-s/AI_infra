-- Phase 4 G2 test: the security policy model. Validation, the merge ("never weaker than the baseline"), who may write, who may read,
-- the effective policy as a column of projects (what the gateway reads), the audit log. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b2a01', 'sp-owner@t.test'), ('00000000-0000-0000-0000-0000000b2a02', 'sp-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b2a03', 'sp-dev@t.test'), ('00000000-0000-0000-0000-0000000b2a04', 'sp-analyst@t.test'), ('00000000-0000-0000-0000-0000000b2a05', 'sp-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b2a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b2a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b2a02', '00000000-0000-0000-0000-0000000b2a03', '00000000-0000-0000-0000-0000000b2a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b2a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b2a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b2a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'sp-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'sp-other-proj') returning id as oproj \gset

-- ---- validation
select pg_temp.check(private.security_policy_problem('{}') is null, 'an empty policy is valid');
select pg_temp.check(private.security_policy_problem('{"v":1,"guardrails":{"pii":{"mode":"mask","threshold":0.5,"fail":"closed","stage":"both"}},"streaming":{"hold_back":true}}') is null, 'a full policy is valid');
select pg_temp.check(private.security_policy_problem(p::jsonb) is not null, 'refused: ' || p) from (values
  ('[]'), ('"x"'), ('{"v":2}'), ('{"other":1}'), ('{"guardrails":[]}'), ('{"guardrails":{"nope":{"mode":"flag"}}}'), ('{"guardrails":{"pii":"flag"}}'),
  ('{"guardrails":{"pii":{"mode":"shout"}}}'), ('{"guardrails":{"injection":{"mode":"mask"}}}'), ('{"guardrails":{"pii":{"mode":5}}}'),
  ('{"guardrails":{"pii":{"threshold":0}}}'), ('{"guardrails":{"pii":{"threshold":1}}}'), ('{"guardrails":{"pii":{"threshold":"0.5"}}}'),
  ('{"guardrails":{"pii":{"fail":"maybe"}}}'), ('{"guardrails":{"injection":{"stage":"out"}}}'), ('{"guardrails":{"tool_abuse":{"stage":"in"}}}'),
  ('{"guardrails":{"pii":{"extra":1}}}'), ('{"streaming":{"hold_back":"yes"}}'), ('{"streaming":{"other":true}}'), ('{"streaming":[]}')) x(p);
select pg_temp.check(private.security_policy_problem(jsonb_build_object('guardrails', jsonb_build_object('pii', jsonb_build_object('mode', 'flag', 'note', repeat('x', 5000))))) is not null, 'refused: over 4 KB');
select pg_temp.check(private.security_policy_problem(null) is not null, 'refused: null');
select pg_temp.denied($q$insert into public.org_security_policies (org_id, policy) values ('$q$ || :'org' || $q$', '{"guardrails":{"x":{}}}')$q$, 'the table itself refuses an invalid policy (check constraint)', '23514');

-- ---- the merge: never weaker than the baseline
select pg_temp.check(pg_temp.merge(null, null) is null and pg_temp.merge('{}', '{}') is null, 'nothing set: no policy at all');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag"}}}', null) = '{"v":1,"guardrails":{"pii":{"mode":"flag","fail":"open","stage":"both"}}}', 'baseline only: defaults filled in (fail open, the stage the guardrail starts with)');
select pg_temp.check(pg_temp.merge(null, '{"guardrails":{"injection":{"mode":"block"}}}') = '{"v":1,"guardrails":{"injection":{"mode":"block","fail":"open","stage":"in"}}}', 'project only: it can switch a guardrail on');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"block"}}}', '{"guardrails":{"pii":{"mode":"flag"}}}') -> 'guardrails' -> 'pii' ->> 'mode' = 'block', 'a project cannot lower block to flag');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"block"}}}', '{"guardrails":{"pii":{"mode":"off"}}}') -> 'guardrails' -> 'pii' ->> 'mode' = 'block', 'a project cannot switch a baseline guardrail off');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag"}}}', '{"guardrails":{"pii":{"mode":"mask"}}}') -> 'guardrails' -> 'pii' ->> 'mode' = 'mask', 'a project can be stricter: flag becomes mask');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"mask"}}}', '{"guardrails":{"pii":{"mode":"block"}}}') -> 'guardrails' -> 'pii' ->> 'mode' = 'block', 'mask becomes block');
select pg_temp.check((pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","threshold":0.8}}}', '{"guardrails":{"pii":{"mode":"flag","threshold":0.6}}}') -> 'guardrails' -> 'pii' ->> 'threshold')::numeric = 0.6, 'the lower threshold wins (stricter)');
select pg_temp.check((pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","threshold":0.6}}}', '{"guardrails":{"pii":{"mode":"flag","threshold":0.9}}}') -> 'guardrails' -> 'pii' ->> 'threshold')::numeric = 0.6, 'a project cannot raise the threshold');
select pg_temp.check(not (pg_temp.merge('{"guardrails":{"pii":{"mode":"flag"}}}', '{"guardrails":{"pii":{"mode":"flag"}}}') -> 'guardrails' -> 'pii' ? 'threshold'), 'no threshold anywhere: none is invented');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","fail":"closed"}}}', '{"guardrails":{"pii":{"mode":"flag","fail":"open"}}}') -> 'guardrails' -> 'pii' ->> 'fail' = 'closed', 'closed (baseline) beats open (project)');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","fail":"open"}}}', '{"guardrails":{"pii":{"mode":"flag","fail":"closed"}}}') -> 'guardrails' -> 'pii' ->> 'fail' = 'closed', 'closed (project) beats open (baseline)');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","stage":"in"}}}', '{"guardrails":{"pii":{"mode":"flag","stage":"out"}}}') -> 'guardrails' -> 'pii' ->> 'stage' = 'both', 'in plus out is both');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","stage":"in"}}}', '{"guardrails":{"pii":{"mode":"flag","stage":"in"}}}') -> 'guardrails' -> 'pii' ->> 'stage' = 'in', 'the same stage stays');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag","stage":"in"}}}', '{"guardrails":{"pii":{"mode":"flag"}}}') -> 'guardrails' -> 'pii' ->> 'stage' = 'both', 'a project that does not say uses the default (both), which is wider than the baseline''s in');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"block","fail":"closed","threshold":0.5,"stage":"in"}}}', '{"guardrails":{"pii":{"mode":"off","fail":"open","threshold":0.1,"stage":"out"}}}') -> 'guardrails' -> 'pii'
  = '{"mode":"block","fail":"closed","stage":"in","threshold":0.5}', 'a project entry that is off contributes nothing (no threshold, fail or stage)');
select pg_temp.check((pg_temp.merge('{"guardrails":{"pii":{"mode":"flag"}}}', '{"guardrails":{"harm":{"mode":"block"}}}') -> 'guardrails') ?& array['pii', 'harm'], 'different guardrails are both kept');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag"}}}', '{"streaming":{"hold_back":true}}') -> 'streaming' ->> 'hold_back' = 'true', 'hold_back on in the project');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"flag"}},"streaming":{"hold_back":true}}', '{"streaming":{"hold_back":false}}') -> 'streaming' ->> 'hold_back' = 'true', 'a project cannot switch hold_back off');
select pg_temp.check(pg_temp.merge(null, '{"streaming":{"hold_back":true}}') is null, 'hold_back alone, with no guardrail on, is no policy');
select pg_temp.check(pg_temp.merge('{"guardrails":{"pii":{"mode":"off"}}}', '{"guardrails":{"pii":{"mode":"off"}}}') is null, 'everything off: no policy');
-- the property over every guardrail and every mode pair: the effective mode is never below the baseline's
select pg_temp.check(not exists (
  select 1 from private.security_guardrail_catalog() c, unnest(c.modes) bm, unnest(c.modes) pm
  where private.security_mode_rank(coalesce(private.merge_security_policy(jsonb_build_object('guardrails', jsonb_build_object(c.id, jsonb_build_object('mode', bm))),
                                                           jsonb_build_object('guardrails', jsonb_build_object(c.id, jsonb_build_object('mode', pm)))) -> 'guardrails' -> c.id ->> 'mode', 'off'))
        < private.security_mode_rank(bm)), 'for every guardrail and every pair of modes: effective >= baseline');

-- ---- who may write
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"pii":{"mode":"flag","threshold":0.7},"injection":{"mode":"block","fail":"closed"}}}');
select public.set_project_security_policy(:'proj', '{"guardrails":{"pii":{"mode":"block"},"harm":{"mode":"flag"}}}');
select pg_temp.reset();
select pg_temp.check((select policy -> 'guardrails' -> 'injection' ->> 'mode' from public.org_security_policies where org_id = :'org') = 'block', 'the owner set the baseline');
select pg_temp.check((select org_id = :'org' and updated_by = '00000000-0000-0000-0000-0000000b2a01' from public.project_security_policies where project_id = :'proj'), 'the owner set the project policy (org derived from the project, who is kept)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a02');
select public.set_org_security_policy(:'org', '{"guardrails":{"pii":{"mode":"flag","threshold":0.7},"injection":{"mode":"block","fail":"closed"},"secrets":{"mode":"mask"}}}');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.org_security_policies o where org_id = :'org' and policy -> 'guardrails' ? 'secrets') = 1, 'an admin can change it');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a03');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', '{}')$q$, 'a developer cannot change the baseline');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'proj' || $q$', '{}')$q$, 'a developer cannot change a project policy');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a04');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', '{}')$q$, 'an analyst cannot change the baseline');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a05');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', '{}')$q$, 'another org''s owner cannot change this baseline');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'proj' || $q$', '{}')$q$, 'another org''s owner cannot change this project''s policy');
select pg_temp.denied($q$select public.set_project_security_policy('00000000-0000-0000-0000-00000000dead', '{}')$q$, 'an unknown project gives the same answer');
select pg_temp.denied($q$select public.set_project_security_policy('$q$ || :'oproj' || $q$', '{"guardrails":{"nope":{}}}')$q$, 'an invalid policy is refused with a clear error (own project)', '22023');
select pg_temp.denied($q$insert into public.org_security_policies (org_id, policy) values ('$q$ || :'other' || $q$', '{}') on conflict (org_id) do update set policy = '{}'$q$, 'no direct writes, even to the own org');
select pg_temp.denied($q$update public.project_security_policies set policy = '{}'$q$, 'no direct updates');
select pg_temp.denied($q$delete from public.org_security_policies$q$, 'no direct deletes');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a01');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', '{"guardrails":{"pii":{"mode":"nonsense"}}}')$q$, 'the owner is refused an invalid mode too', '22023');
select pg_temp.denied($q$select public.set_org_security_policy('$q$ || :'org' || $q$', null)$q$, 'a null policy is refused', '22023');
select pg_temp.reset();
set local role anon;
select pg_temp.denied($q$select public.set_org_security_policy(null, '{}')$q$, 'anonymous callers cannot write');
select pg_temp.denied($q$select * from public.org_security_policies$q$, 'anonymous callers cannot read');
select pg_temp.denied($q$select * from public.security_guardrail_catalog()$q$, 'anonymous callers cannot read the catalog');
reset role;

-- ---- who may read
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a04');
select pg_temp.check((select count(*) from public.org_security_policies) = 1 and (select count(*) from public.project_security_policies) = 1, 'an analyst can read this org''s policies (and only this org''s)');
select pg_temp.check((select count(*) from public.security_guardrail_catalog()) = 7, 'the catalog lists the guardrails');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a05');
select pg_temp.check((select count(*) from public.org_security_policies where org_id = :'org') = 0 and (select count(*) from public.project_security_policies where org_id = :'org') = 0, 'another org sees none of them');
select pg_temp.reset();

-- ---- the effective policy as a column of projects (what the gateway reads)
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'proj') =
  '{"v":1,"guardrails":{"pii":{"mode":"block","fail":"open","stage":"both","threshold":0.7},"harm":{"mode":"flag","fail":"open","stage":"both"},"secrets":{"mode":"mask","fail":"open","stage":"both"},
    "injection":{"mode":"block","fail":"closed","stage":"in"}}}'::jsonb, 'effective = baseline merged with the project (pii raised to block, the baseline''s injection kept)');
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'oproj') is null, 'a project of an org with no policy has none');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a03');
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'pii' ->> 'mode' from public.projects p where p.id = :'proj') = 'block', 'a member can read it as a column through the API');
select pg_temp.reset();
set local role service_role;
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'injection' ->> 'fail' from public.projects p where p.id = :'proj') = 'closed', 'the gateway (service role) can read it');
reset role;
-- a project override alone cannot weaken it later: lower the project to flag/off, the baseline still holds
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a01');
select public.set_project_security_policy(:'proj', '{"guardrails":{"pii":{"mode":"off"},"injection":{"mode":"off"},"secrets":{"mode":"off"}}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'injection' ->> 'mode' from public.projects p where p.id = :'proj') = 'block'
  and (select p.effective_security_policy -> 'guardrails' -> 'pii' ->> 'mode' from public.projects p where p.id = :'proj') = 'flag', 'a project that switches everything off falls back to the baseline');
-- and raising the baseline later lifts the projects under it
select pg_temp.as_user('00000000-0000-0000-0000-0000000b2a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"pii":{"mode":"block"}}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'pii' ->> 'mode' from public.projects p where p.id = :'proj') = 'block', 'raising the baseline lifts every project under it');

-- ---- audit: who changed what, the policy text is not copied
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'org_security_policies.%') >= 2
  and (select count(*) from public.audit_log where org_id = :'org' and action like 'project_security_policies.%') >= 2, 'baseline and project changes are in the audit log');
select pg_temp.check((select bool_and(actor is not null) from public.audit_log where org_id = :'org' and action like '%security_policies.%'), 'with the person who made them');

-- ---- cleanup: deleting the project or the org removes the policies
delete from public.projects where id = :'proj';
select pg_temp.check((select count(*) from public.project_security_policies where project_id = :'proj') = 0, 'deleting the project removes its policy');
delete from public.orgs where id = :'org';
select pg_temp.check((select count(*) from public.org_security_policies where org_id = :'org') = 0, 'deleting the org removes the baseline');

do $$ begin raise notice 'SECURITY POLICIES G2 TESTS PASSED'; end $$;
rollback;
