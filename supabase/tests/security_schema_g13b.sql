-- Phase 4 G13b test: the output JSON schema of a project. The schema check, who may save it, one per project, the effective policy (what the gateway reads), keyword rules unaffected, the audit log. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b4a01', 'ss-owner@t.test'), ('00000000-0000-0000-0000-0000000b4a02', 'ss-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b4a03', 'ss-dev@t.test'), ('00000000-0000-0000-0000-0000000b4a04', 'ss-analyst@t.test'), ('00000000-0000-0000-0000-0000000b4a05', 'ss-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b4a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b4a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b4a02', '00000000-0000-0000-0000-0000000b4a03', '00000000-0000-0000-0000-0000000b4a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b4a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b4a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b4a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'ss-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'ss-other-proj') returning id as oproj \gset
insert into public.projects (org_id, name) values (:'org', 'ss-proj-2') returning id as proj2 \gset

-- ---- the schema check (the subset the gateway understands)
select pg_temp.check(private.json_schema_problem(c::jsonb) is null, 'accepted: ' || left(c, 70)) from (values
  ('{"type":"object"}'),
  ('{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":40},"age":{"type":["integer","null"],"minimum":0,"maximum":150}},"required":["name"],"additionalProperties":false}'),
  ('{"type":"array","items":{"type":"string","enum":["a","b"]},"minItems":1,"maxItems":5}'),
  ('{"type":"object","properties":{"x":{"anyOf":[{"type":"string"},{"type":"number"}]},"c":{"const":3}},"additionalProperties":{"type":"string"},"title":"t","description":"d","$schema":"http://json-schema.org/draft-07/schema#"}')) x(c);
select pg_temp.check(private.json_schema_problem(c::jsonb) is not null, 'refused: ' || left(c, 70)) from (values
  ('[]'), ('"x"'), ('{"type":"nope"}'), ('{"type":5}'), ('{"type":["string",7]}'), ('{"type":"object","pattern":"^a"}'), ('{"type":"object","format":"email"}'),
  ('{"type":"object","$ref":"#/x"}'), ('{"type":"object","oneOf":[]}'), ('{"type":"object","properties":[]}'), ('{"type":"object","properties":{"a":5}}'),
  ('{"type":"object","required":"a"}'), ('{"type":"object","required":[1]}'), ('{"type":"array","items":"x"}'), ('{"anyOf":[]}'), ('{"anyOf":{}}'),
  ('{"type":"object","additionalProperties":"no"}'), ('{"enum":[]}'), ('{"enum":"a"}'), ('{"type":"number","minimum":"1"}'), ('{"type":"string","minLength":-1}'),
  ('{"type":"string","maxLength":1.5}'), ('{"type":"array","minItems":"2"}')) x(c);
select pg_temp.check(private.json_schema_problem('{"a":{"a":{"a":{"a":{"a":{"a":{"a":{}}}}}}}}'::jsonb) is not null, 'refused: nested far too deeply');
select pg_temp.check(private.json_schema_problem((select jsonb_build_object('type', 'object', 'properties', jsonb_object_agg('p' || i, '{"type":"string"}'::jsonb)) from generate_series(1, 101) i)) is not null, 'refused: 101 properties');
select pg_temp.check(private.security_rule_problem('schema', '{"schema":{"type":"object"}}') is null, 'a schema rule is valid');
select pg_temp.check(private.security_rule_problem('schema', c::jsonb) is not null, 'refused: schema rule ' || c) from (values ('{}'), ('{"schema":{}}'), ('{"schema":[]}'), ('{"schema":{"type":"nope"}}'), ('{"schema":{"type":"object"},"extra":1}')) x(c);
select pg_temp.check(private.security_rule_problem('keywords', '{"words":["bitcoin"],"stage":"in","action":"flag"}') is null, 'keyword rules are still valid');
select pg_temp.denied($q$insert into public.security_rules (org_id, kind, name, config) values ('$q$ || :'org' || $q$', 'schema', 'x', '{"schema":{"type":"object"}}')$q$, 'a schema cannot belong to the whole organization (check constraint)', '23514');

-- ---- who may save
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a01');
select public.save_output_schema(:'proj', true, '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}') as s1 \gset
select pg_temp.reset();
select pg_temp.check((select kind = 'schema' and project_id = :'proj' and org_id = :'org' and enabled and created_by = '00000000-0000-0000-0000-0000000b4a01' from public.security_rules where id = :'s1'), 'the owner saved a schema (the org is taken from the project; who is kept)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a02');
select public.save_output_schema(:'proj', true, '{"type":"object","properties":{"answer":{"type":"string"},"score":{"type":"number"}},"required":["answer","score"]}') as s2 \gset
select pg_temp.reset();
select pg_temp.check(:'s1' = :'s2' and (select count(*) from public.security_rules where project_id = :'proj' and kind = 'schema') = 1, 'an admin changes the same schema: one per project');
select pg_temp.check((select config -> 'schema' -> 'required' ? 'score' from public.security_rules where id = :'s1'), '...and the new text is stored');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a03');
select pg_temp.denied($q$select public.save_output_schema('$q$ || :'proj' || $q$', true, '{"type":"object"}')$q$, 'a developer cannot save a schema');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a04');
select pg_temp.denied($q$select public.save_output_schema('$q$ || :'proj' || $q$', true, '{"type":"object"}')$q$, 'an analyst cannot save a schema');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a05');
select pg_temp.denied($q$select public.save_output_schema('$q$ || :'proj' || $q$', true, '{"type":"object"}')$q$, 'another org''s owner cannot save one here');
select pg_temp.denied($q$select public.save_output_schema('00000000-0000-0000-0000-00000000dead', true, '{"type":"object"}')$q$, 'an unknown project gives the same answer');
select pg_temp.denied($q$select public.delete_security_rule('$q$ || :'s1' || $q$')$q$, 'nor delete it');
select pg_temp.denied($q$select public.save_output_schema('$q$ || :'oproj' || $q$', true, '{"type":"nope"}')$q$, 'an invalid schema is refused with a clear error (own project)', '22023');
select pg_temp.denied($q$select public.save_output_schema('$q$ || :'oproj' || $q$', true, '{"type":"object","pattern":"x"}')$q$, 'a keyword outside the subset is named, not ignored', '22023');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'other' || $q$', null, '$q$ || :'s1' || $q$', 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'a schema row cannot be taken over through another org''s rule function');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a01');
select pg_temp.denied($q$select public.save_security_rule('$q$ || :'org' || $q$', '$q$ || :'proj' || $q$', '$q$ || :'s1' || $q$', 'x', true, '{"words":["xx"],"stage":"in","action":"flag"}')$q$, 'the keyword function cannot overwrite a schema row', '23514');
select pg_temp.reset();

-- ---- the effective policy carries the schema, separately from the keyword rules
select public.save_security_rule(:'org', null, null, 'sr1', true, '{"words":["bitcoin"],"stage":"in","action":"flag"}') from (select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a01')) x;
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy -> 'schema' -> 'required' ? 'score' and jsonb_array_length(p.effective_security_policy -> 'rules') = 1 and p.effective_security_policy -> 'guardrails' = '{}'::jsonb from public.projects p where p.id = :'proj'), 'schema and keyword rules both reach the gateway, in separate parts');
select pg_temp.check((select not (p.effective_security_policy ? 'schema') from public.projects p where p.id = :'proj2'), 'another project of the org has no schema');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a01');
select public.save_output_schema(:'proj', false, '{"type":"object"}');
select pg_temp.reset();
select pg_temp.check((select not (p.effective_security_policy ? 'schema') from public.projects p where p.id = :'proj'), 'switched off: the gateway does not get it');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a01');
select public.delete_security_rule(:'s1');
select public.delete_security_rule(r.id) from public.security_rules r where r.org_id = :'org';
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy from public.projects p where p.id = :'proj') is null, 'nothing set at all: no policy');
-- a schema alone (no guardrail, no rule) is a policy, and the streaming switch comes with it
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a01');
select public.save_output_schema(:'proj', true, '{"type":"object"}');
select public.set_project_security_policy(:'proj', '{"streaming":{"hold_back":true}}');
select pg_temp.reset();
select pg_temp.check((select p.effective_security_policy = '{"v":1,"guardrails":{},"schema":{"type":"object"},"streaming":{"hold_back":true}}'::jsonb from public.projects p where p.id = :'proj'), 'a schema alone is a policy');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b4a04');
select pg_temp.check((select count(*) from public.security_rules where kind = 'schema') = 1, 'an analyst can read it (and only this org''s)');
select pg_temp.reset();

-- ---- audit
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'security_rules.%') >= 3 and (select bool_and(actor is not null) from public.audit_log where org_id = :'org' and action like 'security_rules.%'), 'schema changes are in the audit log, with the person');

-- ---- cleanup
delete from public.projects where id = :'proj';
select pg_temp.check((select count(*) from public.security_rules where project_id = :'proj') = 0, 'deleting the project removes its schema');
delete from public.orgs where id = :'org';

do $$ begin raise notice 'SECURITY SCHEMA G13B TESTS PASSED'; end $$;
rollback;
