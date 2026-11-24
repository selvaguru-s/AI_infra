-- Module 1.5 test: model catalog visibility + seed health. One transaction, rolled back.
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

-- ---- seed health (reads the real seeded catalog) ----
select pg_temp.check((select count(*) from public.models where owner_org_id is null and enabled) >= 10, 'at least 10 public models seeded');
select pg_temp.check((select count(distinct provider) from public.model_routes) >= 5, 'routes cover at least 5 providers');
-- a model may wait without an enabled route only when it was imported (module C3b): it has routes, and none of them was ever deployed
select pg_temp.check(not exists (select 1 from public.models m where m.owner_org_id is null and m.enabled and (m.capabilities ->> 'chat' = 'true' or m.capabilities ->> 'embeddings' = 'true')
   and not exists (select 1 from public.model_routes r where r.model_id = m.id and r.enabled)
   and (not exists (select 1 from public.model_routes r where r.model_id = m.id) or exists (select 1 from public.model_routes r where r.model_id = m.id and r.deployed_at is not null))),
   'every public model has an enabled route (or is an import whose routes are all still undeployed)');
select pg_temp.check(not exists (select 1 from public.model_routes r group by r.model_id having min(priority) <> 1), 'every model has a priority-1 route');
select pg_temp.check(not exists (select 1 from public.model_aliases a join public.models m on m.public_name = a.alias), 'no alias shadows a real model name');
select pg_temp.check(not exists (select 1 from public.models where public_name ~ '^claude-.*[0-9]\.[0-9]'), 'canonical claude ids use dashes (dotted forms are aliases)');
select pg_temp.check((select count(*) from public.model_aliases where alias = 'claude-sonnet-5.5') = 1, 'dotted claude alias exists');

-- ---- visibility ----
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a@t.test'),('00000000-0000-0000-0000-0000000000b1','b@t.test');
select org_id as org_a from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1' \gset
select org_id as org_b from public.org_members where user_id='00000000-0000-0000-0000-0000000000b1' \gset
insert into public.models (public_name, owner_org_id, display_name, context_length) values ('org/a-private-v1', :'org_a', 'A private', 8000);
insert into public.model_aliases (alias, model_id) select 'a-private', id from public.models where public_name = 'org/a-private-v1';
insert into public.models (public_name, owner_org_id, display_name, context_length) values ('org/a-private-v1', :'org_b', 'B same name', 8000);  -- same name, different tenant: allowed

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.check((select count(*) from public.models where owner_org_id is null) >= 10, 'tenant sees public catalog');
select pg_temp.check((select count(*) from public.models where owner_org_id = :'org_a') = 1, 'tenant sees its own model');
select pg_temp.check((select count(*) from public.models where owner_org_id = :'org_b') = 0, 'tenant cannot see another tenant model');
select pg_temp.check((select count(*) from public.model_aliases where alias = 'a-private') = 1, 'tenant sees alias of visible model');
select pg_temp.denied('select * from public.model_routes', 'tenants cannot read model_routes (our cost prices)');
select pg_temp.denied('insert into public.models (public_name, display_name, context_length) values (''evil'', ''x'', 1)', 'tenants cannot add models');
select pg_temp.denied('update public.models set enabled = false', 'tenants cannot edit models');
select pg_temp.denied('delete from public.model_aliases', 'tenants cannot delete aliases');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.check((select count(*) from public.model_aliases where alias = 'a-private') = 0, 'alias of another tenant model is hidden');
select pg_temp.reset();

-- ---- constraints ----
select pg_temp.denied('insert into public.models (public_name, display_name, context_length) values (''gpt-5'', ''dup'', 1)', 'duplicate public name rejected', '23505');
select pg_temp.denied('insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price) select id, ''openai'', ''x'', 1, 1, 1 from public.models where public_name = ''gpt-5''', 'duplicate (model, priority) rejected', '23505');
select pg_temp.denied('insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price) select id, ''openai'', ''y'', 9, -1, 1 from public.models where public_name = ''gpt-5''', 'negative price rejected', '23514');
select pg_temp.denied('insert into public.models (public_name, display_name, context_length) values (''Bad Name'', ''x'', 1)', 'invalid model name rejected', '23514');
set local role anon;
select pg_temp.denied('select * from public.models', 'anon cannot read models');
select pg_temp.reset();
rollback;
\echo CATALOG 1.5 TESTS PASSED
