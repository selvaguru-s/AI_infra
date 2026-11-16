-- Module 3.3a test: agents, rules, defaults (roles, same-org guards, validation). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003300a1', 'ms-owner@t.test'), ('00000000-0000-0000-0000-0000003300b1', 'ms-other@t.test'),
  ('00000000-0000-0000-0000-0000003300a2', 'ms-analyst@t.test'), ('00000000-0000-0000-0000-0000003300a3', 'ms-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003300a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003300b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000003300a2', '00000000-0000-0000-0000-0000003300a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000003300a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000003300a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'ms-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'org', 'ms-proj2') returning id as proj2 \gset
insert into public.projects (org_id, name) values (:'other', 'ms-other-proj') returning id as other_proj \gset
insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (:'org', :'proj', 'ms', 'gw_live_ms01', repeat('5', 64)) returning id as key \gset
insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (:'other', :'other_proj', 'msx', 'gw_live_ms02', repeat('6', 64)) returning id as other_key \gset
insert into public.model_profiles (org_id, name, mode, fixed_model) values (:'other', 'their-bot', 'specific', 'gpt-5') returning id as other_profile \gset

-- a developer builds the spec's example agents and rules
select pg_temp.as_user('00000000-0000-0000-0000-0000003300a3');
insert into public.model_profiles (org_id, name, mode, fixed_model, locked, fallbacks) values (:'org', 'support-bot', 'specific', 'claude-haiku-5-5', true, '{gpt-5-mini}') returning id as bot \gset
insert into public.model_profiles (org_id, project_id, name, mode, goal, limits) values (:'org', :'proj', 'code-reviewer', 'auto', 'quality', '{"max_output_price": 15}') returning id as reviewer \gset
select pg_temp.check((select created_by = '00000000-0000-0000-0000-0000003300a3' from public.model_profiles where id = :'bot'), 'created_by is the signed-in user');
insert into public.model_rules (org_id, scope, scope_id, pattern, action, goal) values (:'org', 'project', :'proj', 'gpt-4o', 'auto', 'cost');
insert into public.model_rules (org_id, scope, pattern, action, target) values (:'org', 'org', 'claude-*', 'model', 'claude-sonnet-5-5');
insert into public.model_rules (org_id, scope, scope_id, pattern, action) values (:'org', 'agent', :'bot', '*', 'default');
insert into public.model_rules (org_id, scope, scope_id, pattern, action, target) values (:'org', 'key', :'key', 'gpt-5', 'model', 'gpt-5-mini');
update public.api_keys set profile_id = :'bot' where id = :'key';
select pg_temp.check((select count(*) from public.model_rules where org_id = :'org') = 4, 'a developer can create rules at every scope');
select pg_temp.check((select profile_id from public.api_keys where id = :'key') = :'bot', 'a developer can attach an agent to a key');

-- validation
select pg_temp.denied(format($f$insert into public.model_profiles (org_id, name, mode) values (%L, 'x', 'specific')$f$, :'org'), 'specific mode needs a model', '23514');
select pg_temp.denied(format($f$insert into public.model_profiles (org_id, name) values (%L, 'Support Bot')$f$, :'org'), 'agent names are lowercase slugs', '23514');
select pg_temp.denied(format($f$insert into public.model_profiles (org_id, name) values (%L, 'support-bot')$f$, :'org'), 'agent names are unique in an org', '23505');
select pg_temp.denied(format($f$insert into public.model_profiles (org_id, name, fallbacks) values (%L, 'many', '{a,b,c,d,e,f}')$f$, :'org'), 'at most 5 fallbacks', '23514');
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, pattern, action) values (%L, 'org', 'gpt-4o', 'model')$f$, :'org'), 'a model rule needs a target', '23514');
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, pattern, action, target) values (%L, 'org', 'GPT 4o; drop', 'model', 'x')$f$, :'org'), 'patterns are model names with * only', '23514');
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, pattern, action, target) values (%L, 'project', 'x', 'model', 'y')$f$, :'org'), 'a project rule needs its project', '23514');

-- same-org guards (the RLS check only sees org_id; these stop pointing at another tenant's objects)
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, scope_id, pattern, action) values (%L, 'project', %L, '*', 'default')$f$, :'org', :'other_proj'), 'a rule cannot target another org''s project', '23514');
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, scope_id, pattern, action) values (%L, 'agent', %L, '*', 'default')$f$, :'org', :'other_profile'), 'a rule cannot target another org''s agent', '23514');
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, scope_id, pattern, action) values (%L, 'key', %L, '*', 'default')$f$, :'org', :'other_key'), 'a rule cannot target another org''s key', '23514');
select pg_temp.denied(format($f$insert into public.model_profiles (org_id, project_id, name) values (%L, %L, 'sneaky')$f$, :'org', :'other_proj'), 'an agent cannot live in another org''s project', '23514');
select pg_temp.denied(format($f$update public.model_profiles set org_id = %L where id = %L$f$, :'other', :'bot'), 'a row cannot move to another org');
reset role;
select pg_temp.denied(format($f$update public.api_keys set profile_id = %L where id = %L$f$, :'other_profile', :'key'), 'a key cannot use another org''s agent', '23514');
update public.api_keys set project_id = :'proj' where id = :'key';
select pg_temp.denied(format($f$insert into public.api_keys (org_id, project_id, name, prefix, secret_hash, profile_id) values (%L, %L, 'p2', 'gw_live_ms03', %L, %L)$f$, :'org', :'proj2', repeat('7', 64), :'reviewer'), 'a project-only agent cannot be used by another project''s key', '23514');

-- defaults: owners/admins only, validated
select pg_temp.as_user('00000000-0000-0000-0000-0000003300a1');
update public.orgs set default_model = 'gpt-5-mini' where id = :'org';
update public.projects set routing_settings = '{"default_model": "deepseek-chat", "unknown_to_default": true}' where id = :'proj';
select pg_temp.check((select default_model from public.orgs where id = :'org') = 'gpt-5-mini', 'the owner sets the org default model');
select pg_temp.check((select routing_settings ->> 'default_model' from public.projects where id = :'proj') = 'deepseek-chat', 'the owner sets the project default');
select pg_temp.denied(format($f$update public.projects set routing_settings = '{"default_model": 5}' where id = %L$f$, :'proj'), 'routing settings are validated', '23514');
select pg_temp.denied(format($f$update public.projects set routing_settings = '{"surprise": true}' where id = %L$f$, :'proj'), 'unknown routing settings are refused', '23514');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000003300a3');
update public.orgs set default_model = 'gpt-5' where id = :'org';
select pg_temp.check((select default_model from public.orgs where id = :'org') = 'gpt-5-mini', 'a developer cannot change the org default (no rows updated)');
reset role;

-- analysts read, never write
select pg_temp.as_user('00000000-0000-0000-0000-0000003300a2');
select pg_temp.check((select count(*) from public.model_profiles where org_id = :'org') = 2 and (select count(*) from public.model_rules where org_id = :'org') = 4, 'an analyst reads agents and rules');
select pg_temp.denied(format($f$insert into public.model_rules (org_id, scope, pattern, action) values (%L, 'org', '*', 'default')$f$, :'org'), 'an analyst cannot add rules');
update public.model_profiles set locked = false where id = :'bot';
reset role;
select pg_temp.check((select locked from public.model_profiles where id = :'bot'), 'an analyst''s update changes nothing');

-- another org sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000003300b1');
select pg_temp.check((select count(*) from public.model_profiles where org_id = :'org') = 0 and (select count(*) from public.model_rules where org_id = :'org') = 0, 'another org sees none of it');
select pg_temp.denied(format($f$insert into public.model_profiles (org_id, name) values (%L, 'intruder')$f$, :'org'), 'another org cannot add agents here');
reset role;

-- audit trail and cascade
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'model_%') >= 6, 'changes are in the audit log');
delete from public.model_profiles where id = :'bot';
select pg_temp.check((select profile_id is null from public.api_keys where id = :'key') and (select count(*) from public.model_rules where scope = 'agent' and scope_id = :'bot') = 0,
                     'deleting an agent detaches its keys and removes its rules');
delete from public.api_keys where project_id = :'proj';
delete from public.projects where id = :'proj';
select pg_temp.check((select count(*) from public.model_rules where scope = 'project' and scope_id = :'proj') = 0, 'deleting a project removes its rules');

do $$ begin raise notice 'MODEL SELECTION 3.3 TESTS PASSED'; end $$;
rollback;
