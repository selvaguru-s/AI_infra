-- Module 3.7a test: prompts, versions, labels (roles, immutability, same-org guards, validation). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003700a1', 'pr-owner@t.test'), ('00000000-0000-0000-0000-0000003700b1', 'pr-other@t.test'),
  ('00000000-0000-0000-0000-0000003700a2', 'pr-analyst@t.test'), ('00000000-0000-0000-0000-0000003700a3', 'pr-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003700a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003700b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000003700a2', '00000000-0000-0000-0000-0000003700a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000003700a2', 'analyst'), (:'org', '00000000-0000-0000-0000-0000003700a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'pr-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'pr-other-proj') returning id as other_proj \gset
insert into public.prompts (org_id, project_id, slug) values (:'other', :'other_proj', 'theirs') returning id as other_prompt \gset
insert into public.prompt_versions (org_id, prompt_id, version, messages) values (:'other', :'other_prompt', 1, '[{"role":"user","content":"x"}]') returning id as other_version \gset

-- a developer creates a prompt, two versions and labels
select pg_temp.as_user('00000000-0000-0000-0000-0000003700a3');
insert into public.prompts (org_id, project_id, slug, description) values (:'org', :'proj', 'support-reply', 'Replies to tickets') returning id as pr \gset
insert into public.prompt_versions (org_id, prompt_id, version, messages, default_model, params, note)
  values (:'org', :'pr', 99, '[{"role":"system","content":"You help {{customer}}."},{"role":"user","content":"{{question}}"}]', 'gpt-5-mini', '{"temperature":0.2,"max_tokens":300}', 'first') returning id as v1 \gset
insert into public.prompt_versions (org_id, prompt_id, messages, note) values (:'org', :'pr', '[{"role":"user","content":"{{question}} Be brief."}]', 'second') returning id as v2 \gset
select pg_temp.check((select array_agg(version order by version) from public.prompt_versions where prompt_id = :'pr') = array[1, 2], 'versions are numbered 1, 2 by the database (a given 99 is ignored)');
select pg_temp.check((select created_by = '00000000-0000-0000-0000-0000003700a3' from public.prompt_versions where id = :'v1'), 'created_by is the signed-in user');
insert into public.prompt_labels (org_id, prompt_id, label, version_id) values (:'org', :'pr', 'production', :'v1');
insert into public.prompt_labels (org_id, prompt_id, label, version_id) values (:'org', :'pr', 'staging', :'v2');
-- promote and roll back are one update
update public.prompt_labels set version_id = :'v2' where prompt_id = :'pr' and label = 'production';
select pg_temp.check((select version_id = :'v2' from public.prompt_labels where prompt_id = :'pr' and label = 'production'), 'promote: the production label moves to v2');
update public.prompt_labels set version_id = :'v1' where prompt_id = :'pr' and label = 'production';
select pg_temp.check((select version_id = :'v1' from public.prompt_labels where prompt_id = :'pr' and label = 'production'), 'rollback: the label moves back to v1');

-- immutability
select pg_temp.denied(format($f$update public.prompt_versions set note = 'edited' where id = %L$f$, :'v1'), 'a version cannot be edited (no update privilege)');
select pg_temp.denied(format($f$delete from public.prompt_versions where id = %L$f$, :'v1'), 'a version cannot be deleted on its own');
reset role;
select pg_temp.denied(format($f$update public.prompt_versions set note = 'edited' where id = %L$f$, :'v1'), 'not even by a privileged role (trigger)', '23514');
select pg_temp.as_user('00000000-0000-0000-0000-0000003700a3');

-- validation
select pg_temp.denied(format($f$insert into public.prompts (org_id, project_id, slug) values (%L, %L, 'Bad Slug')$f$, :'org', :'proj'), 'slugs are lowercase', '23514');
select pg_temp.denied(format($f$insert into public.prompts (org_id, project_id, slug) values (%L, %L, 'support-reply')$f$, :'org', :'proj'), 'slugs are unique per project', '23505');
select pg_temp.denied(format($f$insert into public.prompt_versions (org_id, prompt_id, messages) values (%L, %L, '[]')$f$, :'org', :'pr'), 'messages cannot be empty', '23514');
select pg_temp.denied(format($f$insert into public.prompt_versions (org_id, prompt_id, messages) values (%L, %L, '[{"role":"robot","content":"x"}]')$f$, :'org', :'pr'), 'roles are checked', '23514');
select pg_temp.denied(format($f$insert into public.prompt_versions (org_id, prompt_id, messages) values (%L, %L, '[{"role":"user","content":5}]')$f$, :'org', :'pr'), 'content must be text', '23514');
select pg_temp.denied(format($f$insert into public.prompt_versions (org_id, prompt_id, messages, params) values (%L, %L, '[{"role":"user","content":"x"}]', '{"evil":1}')$f$, :'org', :'pr'), 'only known params are allowed', '23514');
select pg_temp.denied(format($f$insert into public.prompt_labels (org_id, prompt_id, label, version_id) values (%L, %L, 'Prod!', %L)$f$, :'org', :'pr', :'v1'), 'labels are lowercase slugs', '23514');

-- same-org guards
select pg_temp.denied(format($f$insert into public.prompts (org_id, project_id, slug) values (%L, %L, 'sneaky')$f$, :'org', :'other_proj'), 'a prompt cannot live in another org''s project', '23514');
select pg_temp.denied(format($f$insert into public.prompt_versions (org_id, prompt_id, messages) values (%L, %L, '[{"role":"user","content":"x"}]')$f$, :'org', :'other_prompt'), 'no version on another org''s prompt', '23514');
select pg_temp.denied(format($f$insert into public.prompt_labels (org_id, prompt_id, label, version_id) values (%L, %L, 'x', %L)$f$, :'org', :'pr', :'other_version'), 'a label cannot point at another org''s version', '23514');
select pg_temp.denied(format($f$update public.prompt_labels set version_id = %L where prompt_id = %L and label = 'staging'$f$, :'other_version', :'pr'), 'promote cannot cross orgs', '23514');
select pg_temp.denied(format($f$update public.prompts set org_id = %L where id = %L$f$, :'other', :'pr'), 'a prompt cannot move to another org');
reset role;
-- a version of a different prompt of the SAME org cannot be a label target either
insert into public.prompts (org_id, project_id, slug) values (:'org', :'proj', 'second') returning id as pr2 \gset
insert into public.prompt_versions (org_id, prompt_id, messages) values (:'org', :'pr2', '[{"role":"user","content":"y"}]') returning id as v_other \gset
select pg_temp.denied(format($f$insert into public.prompt_labels (org_id, prompt_id, label, version_id) values (%L, %L, 'mix', %L)$f$, :'org', :'pr', :'v_other'), 'a label must point at a version of its own prompt', '23514');

-- analysts read, never write
select pg_temp.as_user('00000000-0000-0000-0000-0000003700a2');
select pg_temp.check((select count(*) from public.prompts where org_id = :'org') = 2 and (select count(*) from public.prompt_versions where org_id = :'org') = 3 and (select count(*) from public.prompt_labels where org_id = :'org') = 2, 'an analyst reads prompts, versions and labels');
select pg_temp.denied(format($f$insert into public.prompts (org_id, project_id, slug) values (%L, %L, 'nope')$f$, :'org', :'proj'), 'an analyst cannot add prompts');
select pg_temp.denied(format($f$insert into public.prompt_versions (org_id, prompt_id, messages) values (%L, %L, '[{"role":"user","content":"x"}]')$f$, :'org', :'pr'), 'an analyst cannot add versions');
update public.prompt_labels set version_id = :'v2' where prompt_id = :'pr' and label = 'production';
reset role;
select pg_temp.check((select version_id = :'v1' from public.prompt_labels where prompt_id = :'pr' and label = 'production'), 'an analyst''s promote changes nothing');

-- another org sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000003700b1');
select pg_temp.check((select count(*) from public.prompts where org_id = :'org') = 0 and (select count(*) from public.prompt_versions where org_id = :'org') = 0 and (select count(*) from public.prompt_labels where org_id = :'org') = 0, 'another org sees none of it');
select pg_temp.denied(format($f$insert into public.prompts (org_id, project_id, slug) values (%L, %L, 'intruder')$f$, :'org', :'proj'), 'another org cannot add prompts here');
reset role;

-- audit trail and cascade
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'prompt%') >= 6, 'changes are in the audit log');
delete from public.prompts where id = :'pr';
select pg_temp.check((select count(*) from public.prompt_versions where prompt_id = :'pr') = 0 and (select count(*) from public.prompt_labels where prompt_id = :'pr') = 0, 'deleting a prompt removes its versions and labels');
do $$ begin raise notice 'PROMPTS 3.7 TESTS PASSED'; end $$;
rollback;
