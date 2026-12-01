-- Phase 4 G16 test: security labels (the review queue). Validation, who may save and delete, one label per finding, who may read, no text stored, the audit log. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000b6a01', 'sl-owner@t.test'), ('00000000-0000-0000-0000-0000000b6a02', 'sl-admin@t.test'),
  ('00000000-0000-0000-0000-0000000b6a03', 'sl-dev@t.test'), ('00000000-0000-0000-0000-0000000b6a04', 'sl-analyst@t.test'), ('00000000-0000-0000-0000-0000000b6a05', 'sl-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000b6a01' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000b6a05' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-0000000b6a02', '00000000-0000-0000-0000-0000000b6a03', '00000000-0000-0000-0000-0000000b6a04'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000b6a02', 'admin'), (:'org', '00000000-0000-0000-0000-0000000b6a03', 'developer'),
  (:'org', '00000000-0000-0000-0000-0000000b6a04', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'sl-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'sl-other-proj') returning id as oproj \gset

-- ---- who may save
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a01');
select public.save_security_label(:'org', :'proj', 'req-1', 'pii', 'email', 'rules', 'in', 'flag', 1, 'false_positive', 'a test address') as l1 \gset
select public.save_security_label(:'org', null, 'req-2', 'injection', 'injection.user', 'model', 'in', 'block', 0.93, 'confirmed', '') as l2 \gset
select public.save_security_label(:'org', :'proj', 'req-3', 'secrets', '', '', 'in', '', null, 'false_negative', 'a key slipped through') as l3 \gset
select pg_temp.reset();
select pg_temp.check((select verdict = 'false_positive' and finding = 'email' and score = 1 and project_id = :'proj' and created_by = '00000000-0000-0000-0000-0000000b6a01' from public.security_labels where id = :'l1'), 'the owner labelled a false alarm (who is kept)');
select pg_temp.check((select verdict = 'confirmed' and score::numeric = 0.93 and source = 'model' and project_id is null from public.security_labels where id = :'l2'), '...a confirmed model finding with its score');
select pg_temp.check((select verdict = 'false_negative' and finding = '' and action = '' and score is null from public.security_labels where id = :'l3'), '...and a miss (no finding to describe)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a02');
select public.save_security_label(:'org', :'proj', 'req-1', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', 'on second thought') as l1b \gset
select pg_temp.reset();
select pg_temp.check(:'l1' = :'l1b' and (select count(*) from public.security_labels where request_id = 'req-1') = 1 and (select verdict = 'confirmed' and note = 'on second thought' from public.security_labels where id = :'l1'), 'an admin marks the same finding again: one label, now changed');
select pg_temp.check((select count(*) from public.security_labels where request_id = 'req-1' and stage = 'out') = 0, 'a finding on the other side (stage) is another finding');
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a03');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'org' || $q$', null, 'r', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'a developer cannot label');
select pg_temp.denied($q$select public.delete_security_label('$q$ || :'l1' || $q$')$q$, 'a developer cannot delete a label');
select pg_temp.check((select count(*) from public.security_labels) = 0, 'a developer cannot read labels either');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a04');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'org' || $q$', null, 'r', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'an analyst cannot label');
select pg_temp.check((select count(*) from public.security_labels) = 0, 'an analyst cannot read labels');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a05');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'org' || $q$', null, 'r', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'another org''s owner cannot label here');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', '$q$ || :'proj' || $q$', 'r', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'a project of another org cannot be named in my own org');
select pg_temp.denied($q$select public.delete_security_label('$q$ || :'l1' || $q$')$q$, 'nor delete one');
select pg_temp.denied($q$select public.delete_security_label('00000000-0000-0000-0000-00000000dead')$q$, 'an unknown label gives the same answer');
select pg_temp.check((select count(*) from public.security_labels where org_id = :'org') = 0, 'another org sees none of them');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, 'r', 'nope', 'x', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'an unknown guardrail is refused with a clear error', '22023');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, 'r', 'pii', 'x', 'rules', 'in', 'flag', 1, 'maybe', '')$q$, 'an unknown verdict is refused', '22023');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, '', 'pii', 'x', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'an empty request id is refused', '22023');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, 'r', 'pii', 'x', 'rules', 'in', 'flag', 1, 'confirmed', repeat('n', 501))$q$, 'a long note is refused', '22023');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, 'r', 'pii', 'x', 'rules', 'in', 'flag', 7, 'confirmed', '')$q$, 'a score outside 0..1 is refused by the table', '23514');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, 'r', 'pii', '', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'a judged finding must say what it found (table check)', '23514');
select pg_temp.denied($q$select public.save_security_label('$q$ || :'other' || $q$', null, 'r', 'pii', 'email', 'rules', 'in', 'flag', 1, 'false_negative', '')$q$, 'a miss cannot carry a finding (table check)', '23514');
select pg_temp.denied($q$insert into public.security_labels (org_id, request_id, guardrail, finding, verdict) values ('$q$ || :'other' || $q$', 'r', 'pii', 'x', 'confirmed')$q$, 'no direct writes, even to the own org');
select pg_temp.denied($q$update public.security_labels set note = 'x'$q$, 'no direct updates');
select pg_temp.denied($q$delete from public.security_labels$q$, 'no direct deletes');
select pg_temp.reset();
set local role anon;
select pg_temp.denied($q$select public.save_security_label(null, null, 'r', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'anonymous callers cannot write');
select pg_temp.denied($q$select * from public.security_labels$q$, 'anonymous callers cannot read');
reset role;

-- ---- who may read, and delete
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a02');
select pg_temp.check((select count(*) from public.security_labels) = 3, 'an admin reads the org''s labels');
select public.delete_security_label(:'l2');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.security_labels where id = :'l2') = 0, 'an admin deletes one');

-- ---- the table has no column that could hold request text
select pg_temp.check((select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'security_labels'
  and column_name in ('body', 'text', 'prompt', 'content', 'request_body', 'response_body')) = 0, 'no column for request text');

-- ---- the limit
select pg_temp.as_user('00000000-0000-0000-0000-0000000b6a01');
select public.save_security_label(:'org', null, 'bulk-' || i, 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '') from generate_series(1, 4998) i;
select pg_temp.denied($q$select public.save_security_label('$q$ || :'org' || $q$', null, 'one-too-many', 'pii', 'email', 'rules', 'in', 'flag', 1, 'confirmed', '')$q$, 'the 5,001st label is refused', '22023');
select pg_temp.reset();

-- ---- audit
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action like 'security_labels.%') >= 4 and (select bool_and(actor is not null) from public.audit_log where org_id = :'org' and action like 'security_labels.%'), 'labels are in the audit log, with the person');

-- ---- cleanup: deleting the project keeps the label (it is about a past request), deleting the org removes them
delete from public.projects where id = :'proj';
select pg_temp.check((select count(*) from public.security_labels where request_id = 'req-1') = 1 and (select project_id is null from public.security_labels where request_id = 'req-1'), 'deleting the project keeps its labels, without the project');
delete from public.orgs where id = :'org';
select pg_temp.check((select count(*) from public.security_labels where org_id = :'org') = 0, 'deleting the org removes its labels');

do $$ begin raise notice 'SECURITY LABELS G16 TESTS PASSED'; end $$;
rollback;
