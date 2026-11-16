-- Module 3.2a test: feedback table + feedback_upsert. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000032a1', 'fb-owner@t.test'), ('00000000-0000-0000-0000-0000000032b1', 'fb-other@t.test'),
  ('00000000-0000-0000-0000-0000000032a2', 'fb-analyst@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000032a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000032b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id = '00000000-0000-0000-0000-0000000032a2');
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-0000000032a2', 'analyst');
insert into public.projects (org_id, name) values (:'org', 'fb-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'other', 'fb-other-proj') returning id as other_proj \gset
insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (:'org', :'proj', 'fb', 'gw_live_fb01', repeat('1', 64)) returning id as key \gset
insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (:'org', :'proj', 'fb2', 'gw_live_fb02', repeat('2', 64)) returning id as key2 \gset
insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (:'other', :'other_proj', 'fbx', 'gw_live_fb03', repeat('3', 64)) returning id as other_key \gset
\set req 'req_0123456789abcdef01234567'

set local role service_role;
select (public.feedback_upsert(:'org', :'proj', :'req', :'key', -1::smallint, 0, 'wrong tag', '{"expected":"billing"}')).id as fb \gset
reset role;
select pg_temp.check((select rating = -1 and score = 0 and comment = 'wrong tag' and labels ->> 'expected' = 'billing' and source = 'api' and creator = 'key:' || :'key'
                        from public.feedback where id = :'fb'), 'thumbs-down stored with comment and labels');

set local role service_role;
select pg_temp.check((public.feedback_upsert(:'org', :'proj', :'req', :'key', 1::smallint, 1, '', '{}')).id = :'fb', 'same key again: the same row is updated (idempotent)');
reset role;
select pg_temp.check((select rating = 1 and score = 1 and comment is null and updated_at >= created_at from public.feedback where id = :'fb'), 'the update replaced rating, score and comment');
set local role service_role;
select (public.feedback_upsert(:'org', :'proj', :'req', :'key2', null, 0.7, null, null)).id as fb2 \gset
reset role;
select pg_temp.check(:'fb2' <> :'fb' and (select rating is null and score = 0.7 from public.feedback where id = :'fb2'), 'another key gives its own feedback (numeric score only)');

-- the gateway can never mix tenants
set local role service_role;
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, %L, %L, 1::smallint, 1, null, null)$f$, :'org', :'proj', :'req', :'other_key'), 'a key of another org is refused', '22023');
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, %L, %L, 1::smallint, 1, null, null)$f$, :'org', :'other_proj', :'req', :'key'), 'a project of another org is refused', '22023');
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, 'not-a-request-id', %L, 1::smallint, 1, null, null)$f$, :'org', :'proj', :'key'), 'request ids must look like ours', '23514');
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, %L, %L, 1::smallint, 1.5, null, null)$f$, :'org', :'proj', :'req', :'key'), 'score outside 0..1 is refused', '23514');
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, %L, %L, 1::smallint, 1, %L, null)$f$, :'org', :'proj', :'req', :'key', repeat('x', 2001)), 'comments are capped at 2,000 characters', '23514');
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, %L, %L, 1::smallint, 1, null, '[1]')$f$, :'org', :'proj', :'req', :'key'), 'labels must be an object', '23514');
reset role;

-- members read, never write
select pg_temp.as_user('00000000-0000-0000-0000-0000000032a2');
select pg_temp.check((select count(*) from public.feedback where request_id = :'req') = 2, 'an analyst of the org reads its feedback');
select pg_temp.denied(format($f$insert into public.feedback (org_id, project_id, request_id, score, source, creator) values (%L, %L, %L, 1, 'api', 'key:' || %L)$f$, :'org', :'proj', :'req', :'key'), 'members cannot insert feedback directly');
select pg_temp.denied(format($f$update public.feedback set score = 0 where id = %L$f$, :'fb'), 'members cannot edit feedback');
select pg_temp.denied(format($f$select public.feedback_upsert(%L, %L, %L, %L, 1::smallint, 1, null, null)$f$, :'org', :'proj', :'req', :'key'), 'members cannot call feedback_upsert');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000000032b1');
select pg_temp.check((select count(*) from public.feedback where request_id = :'req') = 0, 'another org sees none of it');
reset role;

do $$ begin raise notice 'FEEDBACK 3.2 TESTS PASSED'; end $$;
rollback;
