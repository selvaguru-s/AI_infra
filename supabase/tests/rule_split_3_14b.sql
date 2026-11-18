-- Module 3.14b test: the split_pct of a rule (range, only model rules, roles, isolation). One transaction, rolled back.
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
create function pg_temp.denied(q text, msg text, state text default '23514') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000033e1a1', 'sp-owner@t.test'), ('00000000-0000-0000-0000-00000033e1b1', 'sp-other@t.test'),
  ('00000000-0000-0000-0000-00000033e1a2', 'sp-analyst@t.test'), ('00000000-0000-0000-0000-00000033e1a3', 'sp-dev@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-00000033e1a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-00000033e1b1' \gset
delete from public.orgs where id in (select org_id from public.org_members where user_id in ('00000000-0000-0000-0000-00000033e1a2', '00000000-0000-0000-0000-00000033e1a3'));
insert into public.org_members (org_id, user_id, role) values (:'org', '00000000-0000-0000-0000-00000033e1a2', 'analyst'), (:'org', '00000000-0000-0000-0000-00000033e1a3', 'developer');

-- a developer creates a normal rule and a canary
select pg_temp.as_user('00000000-0000-0000-0000-00000033e1a3');
insert into public.model_rules (org_id, scope, pattern, action, target) values (:'org', 'org', 'gpt-5', 'model', 'gpt-5-mini') returning id as plain \gset
select pg_temp.check((select split_pct = 100 from public.model_rules where id = :'plain'), 'the default is every matching request (100)');
insert into public.model_rules (org_id, scope, pattern, action, target, split_pct) values (:'org', 'org', 'gpt-4o', 'model', 'gpt-5-mini', 10) returning id as canary \gset
select pg_temp.check((select split_pct = 10 from public.model_rules where id = :'canary'), 'a developer sets a 10% canary');
update public.model_rules set split_pct = 99 where id = :'canary';
update public.model_rules set split_pct = 1 where id = :'canary';
select pg_temp.denied($q$update public.model_rules set split_pct = 0 where id = '$q$ || :'canary' || $q$'$q$, '0% is refused');
select pg_temp.denied($q$update public.model_rules set split_pct = 101 where id = '$q$ || :'canary' || $q$'$q$, '101% is refused');
select pg_temp.denied($q$update public.model_rules set split_pct = null where id = '$q$ || :'canary' || $q$'$q$, 'null is refused', '23502');
select pg_temp.denied($q$insert into public.model_rules (org_id, scope, pattern, action, split_pct) values ('$q$ || :'org' || $q$', 'org', 'gpt-4o', 'default', 10)$q$, 'only model rules can be split');
select pg_temp.denied($q$insert into public.model_rules (org_id, scope, pattern, action, goal, split_pct) values ('$q$ || :'org' || $q$', 'org', 'gpt-4o', 'auto', 'cost', 50)$q$, 'an auto rule cannot be split');
select pg_temp.denied($q$update public.model_rules set action = 'default', target = null where id = '$q$ || :'canary' || $q$'$q$, 'a split rule cannot be turned into a default rule');

-- an analyst reads it but cannot change it; another organization sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-00000033e1a2');
select pg_temp.check((select split_pct = 1 from public.model_rules where id = :'canary'), 'an analyst can read the split');
update public.model_rules set split_pct = 90 where id = :'canary';
select pg_temp.check((select split_pct = 1 from public.model_rules where id = :'canary'), 'an analyst cannot change it');
select pg_temp.as_user('00000000-0000-0000-0000-00000033e1b1');
select pg_temp.check((select count(*) = 0 from public.model_rules where id = :'canary'), 'another organization cannot see the rule');
update public.model_rules set split_pct = 90 where id = :'canary';
reset role;
select pg_temp.check((select split_pct = 1 from public.model_rules where id = :'canary'), 'another organization cannot change it');
do $$ begin raise notice 'RULE SPLIT 3.14B TESTS PASSED'; end $$;
rollback;
