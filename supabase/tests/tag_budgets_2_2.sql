-- Module 2.2 test: tag_budgets RLS and validation. One transaction, rolled back.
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

insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-0000000000d1','o@t.test'),('00000000-0000-0000-0000-0000000000d2','dev@t.test'),
 ('00000000-0000-0000-0000-0000000000d3','bill@t.test'),('00000000-0000-0000-0000-0000000000d4','adm@t.test'),('00000000-0000-0000-0000-0000000000d9','other@t.test');
select org_id as org from public.org_members where user_id='00000000-0000-0000-0000-0000000000d1' \gset
select org_id as other_org from public.org_members where user_id='00000000-0000-0000-0000-0000000000d9' \gset
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000d2','00000000-0000-0000-0000-0000000000d3','00000000-0000-0000-0000-0000000000d4'));
insert into public.org_members values (:'org','00000000-0000-0000-0000-0000000000d2','developer'),(:'org','00000000-0000-0000-0000-0000000000d3','billing'),(:'org','00000000-0000-0000-0000-0000000000d4','admin');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000d1');
insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (:'org', 'customer', 'acme', 50, '00000000-0000-0000-0000-0000000000d1');
select pg_temp.check((select count(*) from public.tag_budgets) = 1, 'owner creates and reads a tag budget');
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (%L, 'customer', 'acme', 1, '00000000-0000-0000-0000-0000000000d1')$f$, :'org'), 'one budget per tag', '23505');
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (%L, 'bad key!', 'x', 1, '00000000-0000-0000-0000-0000000000d1')$f$, :'org'), 'tag key format is validated', '23514');
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (%L, 'customer', 'x', -1, '00000000-0000-0000-0000-0000000000d1')$f$, :'org'), 'negative budgets refused', '23514');
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (%L, 'customer', 'x', 1, '00000000-0000-0000-0000-0000000000d2')$f$, :'org'), 'created_by cannot be forged');
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (%L, 'customer', 'x', 1, '00000000-0000-0000-0000-0000000000d1')$f$, :'other_org'), 'cannot create budgets in another org');
update public.tag_budgets set monthly_budget_usd = 75 where tag_value = 'acme';
select pg_temp.check((select monthly_budget_usd from public.tag_budgets where tag_value = 'acme') = 75 and (select updated_at > created_at from public.tag_budgets where tag_value = 'acme'), 'budget amount can be changed (updated_at moves)');
select pg_temp.denied($$update public.tag_budgets set tag_value = 'evil'$$, 'the tag itself is immutable');
select pg_temp.reset();

select pg_temp.as_user('00000000-0000-0000-0000-0000000000d4');
select pg_temp.check((select count(*) from public.tag_budgets) = 1, 'admin reads');
insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (:'org', 'feature', 'summarize', 5, '00000000-0000-0000-0000-0000000000d4');
select pg_temp.check((select count(*) from public.tag_budgets) = 2, 'admin creates');
select pg_temp.reset();

select pg_temp.as_user('00000000-0000-0000-0000-0000000000d2');
select pg_temp.check((select count(*) from public.tag_budgets) = 2, 'developer can read');
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd, created_by) values (%L, 'a', 'b', 1, '00000000-0000-0000-0000-0000000000d2')$f$, :'org'), 'developer cannot create');
update public.tag_budgets set monthly_budget_usd = 1;
delete from public.tag_budgets;
select pg_temp.reset();
select pg_temp.check((select count(*) from public.tag_budgets where org_id = :'org') = 2 and (select monthly_budget_usd from public.tag_budgets where tag_value = 'acme') = 75, 'developer update/delete changed nothing (RLS filters the rows)');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000d3');
select pg_temp.check((select count(*) from public.tag_budgets) = 0, 'billing role cannot read budgets');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d9');
select pg_temp.check((select count(*) from public.tag_budgets) = 0, 'another org sees none');
select pg_temp.reset();

select pg_temp.as_user('00000000-0000-0000-0000-0000000000d4');
delete from public.tag_budgets where tag_key = 'feature';
select pg_temp.check((select count(*) from public.tag_budgets) = 1, 'admin deletes a budget');
select pg_temp.reset();

-- the per-org cap keeps the gateway's key lookup bounded
insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd) select :'org', 'bulk', g::text, 1 from generate_series(1, 499) g;
select pg_temp.denied(format($f$insert into public.tag_budgets (org_id, tag_key, tag_value, monthly_budget_usd) values (%L, 'bulk', 'one-too-many', 1)$f$, :'org'), 'at most 500 tag budgets per org', '54000');
rollback;
\echo TAG BUDGETS 2.2 TESTS PASSED
