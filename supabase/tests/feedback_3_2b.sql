-- Module 3.2b test: dashboard feedback (user thumbs), model column, summary. One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000032b0a1', 'fbd-owner@t.test'), ('00000000-0000-0000-0000-00000032b0b1', 'fbd-other@t.test'),
  ('00000000-0000-0000-0000-00000032b0a2', 'fbd-analyst@t.test'), ('00000000-0000-0000-0000-00000032b0a3', 'fbd-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-00000032b0a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-00000032b0b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-00000032b0a2', '00000000-0000-0000-0000-00000032b0a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-00000032b0a2', 'analyst'), (:'org', '00000000-0000-0000-0000-00000032b0a3', 'developer');
insert into public.projects (org_id, name) values (:'org', 'fbd-proj') returning id as proj \gset
insert into public.api_keys (org_id, project_id, name, prefix, secret_hash) values (:'org', :'proj', 'fbd', 'gw_live_fbd1', repeat('4', 64)) returning id as key \gset
\set req 'req_aaaaaaaaaaaaaaaaaaaaaaaa'
\set req2 'req_bbbbbbbbbbbbbbbbbbbbbbbb'

-- who may label
select pg_temp.as_user('00000000-0000-0000-0000-00000032b0a1');
select pg_temp.check(public.can_give_feedback(:'org'), 'an owner may give feedback');
select pg_temp.check(not public.can_give_feedback(:'other'), 'not in another org');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-00000032b0a2');
select pg_temp.check(not public.can_give_feedback(:'org'), 'an analyst may not (read-only role)');
reset role;

set local role service_role;
select (public.feedback_user_upsert(:'org', :'proj', :'req', '00000000-0000-0000-0000-00000032b0a1', 'gpt-5-mini', -1::smallint, '  too long  ')).id as fb \gset
reset role;
select pg_temp.check((select source = 'dashboard' and user_id = '00000000-0000-0000-0000-00000032b0a1' and creator = 'user:00000000-0000-0000-0000-00000032b0a1'
                        and rating = -1 and score = 0 and comment = 'too long' and model = 'gpt-5-mini' from public.feedback where id = :'fb'), 'a user thumb is stored as dashboard feedback with the model');
set local role service_role;
select pg_temp.check((public.feedback_user_upsert(:'org', :'proj', :'req', '00000000-0000-0000-0000-00000032b0a1', null, 1::smallint, null)).id = :'fb', 'changing the thumb updates the same row');
reset role;
select pg_temp.check((select rating = 1 and score = 1 and comment is null and model = 'gpt-5-mini' from public.feedback where id = :'fb'), 'the model is kept when not passed again');

set local role service_role;
select public.feedback_user_upsert(:'org', :'proj', :'req', '00000000-0000-0000-0000-00000032b0a3', 'gpt-5-mini', -1::smallint, null);
select public.feedback_upsert(:'org', :'proj', :'req2', :'key', 1::smallint, 1, null, null, 'claude-haiku-5-5');
select public.feedback_upsert(:'org', :'proj', :'req', :'key', null, 0.5, null, null, 'gpt-5-mini');
select pg_temp.denied(format($f$select public.feedback_user_upsert(%L, %L, %L, '00000000-0000-0000-0000-00000032b0a2', null, 1::smallint, null)$f$, :'org', :'proj', :'req'), 'an analyst''s thumb is refused even through the service role');
select pg_temp.denied(format($f$select public.feedback_user_upsert(%L, %L, %L, '00000000-0000-0000-0000-00000032b0b1', null, 1::smallint, null)$f$, :'org', :'proj', :'req'), 'a non-member''s thumb is refused');
select pg_temp.denied(format($f$select public.feedback_user_upsert(%L, %L, %L, '00000000-0000-0000-0000-00000032b0a1', null, 0::smallint, null)$f$, :'org', :'proj', :'req'), 'a thumb is up or down', '22023');
reset role;

-- summary, as a member (RLS applies)
select pg_temp.as_user('00000000-0000-0000-0000-00000032b0a2');
select pg_temp.check((select ratings = 3 and ups = 1 and downs = 1 and avg_score = 0.5 from public.feedback_summary(:'org', now() - interval '1 day', now() + interval '1 minute') where model = 'gpt-5-mini'),
                     'summary for gpt-5-mini: 3 ratings, 1 up, 1 down, average 0.5');
select pg_temp.check((select ratings = 1 and ups = 1 from public.feedback_summary(:'org', now() - interval '1 day', now() + interval '1 minute', :'proj') where model = 'claude-haiku-5-5'), 'summary filtered by project');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-00000032b0b1');
select pg_temp.check((select count(*) from public.feedback_summary(:'org', now() - interval '1 day', now() + interval '1 minute')) = 0, 'another org''s user gets an empty summary');
select pg_temp.denied(format($f$select public.feedback_user_delete(%L, %L, '00000000-0000-0000-0000-00000032b0b1')$f$, :'org', :'req'), 'users cannot call the delete function');
reset role;

set local role service_role;
select pg_temp.check(public.feedback_user_delete(:'org', :'req', '00000000-0000-0000-0000-00000032b0a1'), 'a user can take their thumb back');
select pg_temp.check(not public.feedback_user_delete(:'org', :'req', '00000000-0000-0000-0000-00000032b0a1'), 'deleting twice is a no-op');
reset role;
select pg_temp.check((select count(*) from public.feedback where request_id = :'req') = 2, 'only that user''s row was removed');

do $$ begin raise notice 'FEEDBACK 3.2B TESTS PASSED'; end $$;
rollback;
