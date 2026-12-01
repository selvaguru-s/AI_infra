-- Phase 4 G13a test: security rules (topic and keyword rules). Validation, who may save and delete, org-wide and project rules, the effective policy with rules (what the gateway reads), the audit log. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b3a01', 'sr-owner@t.test'), ('00000000-0000-0000-0000-0000000b3a02', 'sr-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b3a03', 'sr-dev@t.test'), ('00000000-0000-0000-0000-0000000b3a04', 'sr-analyst@t.test'), ('00000000-0000-0000-0000-0000000b3a05', 'sr-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b3a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b3a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b3a02', '00000000-0000-0000-0000-0000000b3a03', '00000000-0000-0000-0000-0000000b3a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b3a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b3a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b3a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'sr-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'sr-other-proj') returning id as oproj \gset

-- ---- validation
select pg_temp.check(private.security_rule_problem('keywords', '{"words":["bitcoin","crypto currency"],"stage":"both","action":"flag"}') is null, 'a valid flag rule');
select pg_temp.check(private.security_rule_problem('keywords', '{"words":["bitcoin"],"stage":"out","action":"replace","reply":"I cannot discuss that."}') is null, 'a valid replace rule');
select pg_temp.check(private.security_rule_problem('keywords', c::jsonb) is not null, 'refused: ' || c) from (values
  ('{}'), ('[]'), ('{"words":[],"stage":"in","action":"flag"}'), ('{"words":"x","stage":"in","action":"flag"}'), ('{"words":["a"],"stage":"in","action":"flag"}'),
  ('{"words":[" a "],"stage":"in","action":"flag"}'), ('{"words":[5],"stage":"in","action":"flag"}'), ('{"words":["ok word"],"stage":"sideways","action":"flag"}'),
  ('{"words":["ok word"],"stage":"in","action":"shout"}'), ('{"words":["ok word"],"action":"flag"}'), ('{"words":["ok word"],"stage":"in"}'),
  ('{"words":["ok word"],"stage":"in","action":"replace","reply":"x"}'), ('{"words":["ok word"],"stage":"both","action":"replace","reply":"x"}'),
  ('{"words":["ok word"],"stage":"out","action":"replace"}'), ('{"words":["ok word"],"stage":"out","action":"replace","reply":""}'),
  ('{"words":["ok word"],"stage":"out","action":"block","reply":"x"}'), ('{"words":["ok word"],"stage":"in","action":"flag","extra":1}')) x(c);
select pg_temp.check(private.security_rule_problem('keywords', jsonb_build_object('words', (select jsonb_agg('word' || i) from generate_series(1, 51) i), 'stage', 'in', 'action', 'flag')) is not null, 'refused: 51 words');
select pg_temp.check(private.security_rule_problem('keywords', jsonb_build_object('words', jsonb_build_array(repeat('x', 61)), 'stage', 'in', 'action', 'flag')) is not null, 'refused: a 61-character word');
select pg_temp.check(private.security_rule_problem('schema', '{}') is not null and private.security_rule_problem(null, '{}') is not null, 'refused: another kind of rule');
select pg_temp.denied($q$insert into public.security_rules (org_id, kind, name, config) values ('$q$ || :'org' || $q$', 'keywords', 'x', '{"words":["a"]}')$q$, 'the table itself refuses an invalid rule (check constraint)', '23514');

-- ---- who may save
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.save_security_rule(:'org', null, null, 'No crypto', true, '{"words":["bitcoin","crypto"],"stage":"both","action":"flag"}') as r_org \gset
select public.save_security_rule(:'org', :'proj', null, '  Brand voice  ', true, '{"words":["cheap","bargain"],"stage":"out","action":"replace","reply":"Please ask our sales team."}') as r_proj \gset
select pg_temp.reset();
select pg_temp.check((select project_id is null and created_by = '00000000-0000-0000-0000-0000000b3a01' and name = 'No crypto' from public.security_rules where id = :'r_org'), 'the owner saved an organization rule (who is kept)');
select pg_temp.check((select project_id = :'proj' and name = 'Brand voice' from public.security_rules where id = :'r_proj'), 'and a project rule (the name is trimmed)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a02');
select public.save_security_rule(:'org', null, :'r_org', 'No crypto', true, '{"words":["bitcoin","crypto","nft"],"stage":"both","action":"block"}');
select pg_temp.reset();
select pg_temp.check((select config -> 'words' ? 'nft' and config ->> 'action' = 'block' from public.security_rules where id = :'r_org'), 'an admin can change a rule');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a03');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', null, null, 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'a developer cannot save a rule');
select pg_temp.denied($q$select public.delete_security_rule('$q$ || :'r_org' || $q$')$q$, 'a developer cannot delete a rule');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a04');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', null, null, 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'an analyst cannot save a rule');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a05');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', null, null, 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'another org''s owner cannot add a rule here');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', null, '$q$ || :'r_org' || $q$', 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'nor change one');
select pg_temp.denied($q$select public.delete_security_rule('$q$ || :'r_org' || $q$')$q$, 'nor delete one');
select pg_temp.denied($q$select public.delete_security_rule('00000000-0000-0000-0000-00000000dead')$q$, 'an unknown rule gives the same answer');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'other' || $q$', '$q$ || :'proj' || $q$', null, 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'a project of another org cannot be named in my own org');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'other' || $q$', null, '$q$ || :'r_org' || $q$', 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'a rule id of another org cannot be taken over through my own org');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'other' || $q$', null, null, 'x', true, '{"words":["x"],"stage":"in","action":"flag"}')$q$, 'an invalid rule is refused with a clear error (own org)', '22023');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'other' || $q$', null, null, '', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'an empty name is refused', '22023');
select pg_temp.denied($q$insert into public.security_rules (org_id, kind, name, config) values ('$q$ || :'other' || $q$', 'keywords', 'x', '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'no direct writes, even to the own org');
select pg_temp.denied($q$update public.security_rules set enabled = false$q$, 'no direct updates');
select pg_temp.denied($q$delete from public.security_rules$q$, 'no direct deletes');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', null, '$q$ || :'r_proj' || $q$', 'moved', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'a project rule cannot be turned into an organization rule by saving it without its project');
select pg_temp.reset();
set local role anon;
select pg_temp.denied($q$select public.save_security_rule(null, null, null, 'x', true, '{}')$q$, 'anonymous callers cannot write');
select pg_temp.denied($q$select * from public.security_rules$q$, 'anonymous callers cannot read');
reset role;

-- ---- who may read
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a04');
select pg_temp.check((select count(*) from public.security_rules) = 2, 'an analyst can read this org''s rules (and only this org''s)');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a05');
select pg_temp.check((select count(*) from public.security_rules where org_id = :'org') = 0, 'another org sees none of them');
select pg_temp.reset();

-- ---- the effective policy carries the enabled rules (what the gateway reads): organization rules first, then the project's
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'proj') =
  '{"v":1,"guardrails":{},"rules":[{"n":"No crypto","w":["bitcoin","crypto","nft"],"s":"both","a":"block"},{"n":"Brand voice","w":["cheap","bargain"],"s":"out","a":"replace","r":"Please ask our sales team."}]}'::jsonb,
  'rules only: a policy with no guardrails, org rule first, project rule second');
select pg_temp.check((select p.effective_security_policy -> 'rules' from public.projects p where p.id = :'oproj') is null, 'a project of another org gets none of them');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.set_org_security_policy(:'org', '{"guardrails":{"pii":{"mode":"flag"}}}');
select public.save_security_rule(:'org', null, null, 'Switched off', false, '{"words":["unused"],"stage":"in","action":"flag"}') as r_off \gset
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'guardrails' -> 'pii' ->> 'mode' = 'flag' and jsonb_array_length(p.effective_security_policy -> 'rules') = 2 from public.projects p where p.id = :'proj'), 'with guardrails: both parts are there, and a disabled rule is left out');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a03');
select pg_temp.check((select jsonb_array_length(p.effective_security_policy -> 'rules') from public.projects p where p.id = :'proj') = 2, 'a member can read it as a column through the API');
select pg_temp.reset();
set local role service_role;
select pg_temp.check((select p.effective_security_policy -> 'rules' -> 0 ->> 'n' from public.projects p where p.id = :'proj') = 'No crypto', 'the gateway (service role) can read it');
reset role;
-- another project of the same org gets the org rule only
insert into public.projects (org_id, name) values (:'org', 'sr-proj-2') returning id as proj2 \gset
select pg_temp.check((select jsonb_array_length(p.effective_security_policy -> 'rules') = 1 and p.effective_security_policy -> 'rules' -> 0 ->> 'n' = 'No crypto' from public.projects p where p.id = :'proj2'), 'another project of the org gets only the organization''s rule');
-- a project cannot remove or loosen the org's rule: it has no way to touch it
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.delete_security_rule(:'r_off');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.security_rules where id = :'r_off') = 0, 'the owner can delete a rule');
-- the limit
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.save_security_rule(:'org', null, null, 'bulk ' || i, true, '{"words":["bulk word"],"stage":"in","action":"flag"}') from generate_series(1, 48) i;
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', null, null, 'one too many', true, '{"words":["bulk word"],"stage":"in","action":"flag"}')$q$, 'the 51st rule of an organization is refused', '22023');
select pg_temp.reset();

-- the streaming switch alone (no guardrail) still reaches the gateway when there are rules to act on
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.set_org_security_policy(:'org', '{}');
select public.set_project_security_policy(:'proj2', '{"streaming":{"hold_back":true}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'streaming' ->> 'hold_back' = 'true' and p.effective_security_policy -> 'guardrails' = '{}'::jsonb from public.projects p where p.id = :'proj2'), 'rules and the hold-back switch, no guardrail: the switch is kept');
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'oproj') is null, 'no guardrail, no rule: still no policy at all');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.set_project_security_policy(:'proj2', '{}');
select public.set_org_security_policy(:'org', '{"streaming":{"hold_back":true}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'streaming' ->> 'hold_back' = 'true' from public.projects p where p.id = :'proj2'), 'the organization''s switch counts too');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b3a01');
select public.set_org_security_policy(:'org', '{}');
select pg_temp.reset();
select pg_temp.check(not (select p.effective_security_policy ? 'streaming' from public.projects p where p.id = :'proj2'), 'switched off everywhere: not there');

-- ---- audit: who changed what
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'security_rules.%') >= 4, 'rule changes are in the audit log');
select pg_temp.check((select bool_and(actor is not null) from public.audit_log where org_id = :'org' and action like 'security_rules.%'), 'with the person who made them');

-- ---- cleanup
delete from public.projects where id = :'proj';
select pg_temp.check((select count(*) from public.security_rules where project_id = :'proj') = 0, 'deleting the project removes its rules');
delete from public.orgs where id = :'org';
select pg_temp.check((select count(*) from public.security_rules where org_id = :'org') = 0, 'deleting the org removes its rules');

do $$ begin raise notice 'SECURITY RULES G13A TESTS PASSED'; end $$;
rollback;
