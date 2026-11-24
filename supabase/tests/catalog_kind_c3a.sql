-- Module C3a test: model kind, retirement date, route price unit and deployment, and the public catalog that returns them. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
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

-- ================= backfill
select pg_temp.check((select kind from public.models where public_name = 'gpt-5' and owner_org_id is null) = 'chat', 'existing chat models are kind chat');
select pg_temp.check((select kind from public.models where public_name = 'text-embedding-3-small' and owner_org_id is null) = 'embeddings', 'the embedding model is kind embeddings');
select pg_temp.check(not exists (select 1 from public.model_routes where enabled and deployed_at is null), 'every enabled route that serves today counts as deployed');
select pg_temp.check((select count(*) from public.model_routes where enabled and (price_unit <> 'token' or unit_price is not null)) = 0, 'no route that serves has a non-token unit');

-- ================= constraints
select pg_temp.denied($$insert into public.models (public_name, display_name, context_length, kind) values ('zz-bad-kind', 'x', 1000, 'banana')$$, 'an unknown kind is refused');
insert into public.models (public_name, display_name, context_length, kind, retires_at, enabled) values ('zz-c3a-image', 'ZZ image', 4000, 'image', '2027-01-20', true);
select pg_temp.check((select kind = 'image' and retires_at = date '2027-01-20' from public.models where public_name = 'zz-c3a-image'), 'a model keeps its kind and retirement date');
select pg_temp.denied($$insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, price_unit)
  select id, 'azure-openai', 'zz', 1, 0, 0, 'banana' from public.models where public_name = 'zz-c3a-image'$$, 'an unknown price unit is refused');
select pg_temp.denied($$insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, price_unit, unit_price)
  select id, 'azure-openai', 'zz', 1, 1, 2, 'token', 0.5 from public.models where public_name = 'zz-c3a-image'$$, 'a token route does not use unit_price');
select pg_temp.denied($$insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, price_unit, unit_price)
  select id, 'azure-openai', 'zz', 1, 0, 0, 'image', -1 from public.models where public_name = 'zz-c3a-image'$$, 'a negative unit price is refused');
insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, price_unit, unit_price, enabled)
  select id, 'azure-openai', 'zz-c3a-image', 1, 0, 0, 'image', 0.04, true from public.models where public_name = 'zz-c3a-image';
select pg_temp.check((select price_unit = 'image' and unit_price = 0.04 and deployed_at is null from public.model_routes where provider_model_id = 'zz-c3a-image'), 'an image route has a unit price and is not deployed until someone says so');

-- ================= the public catalog (anyone, even signed out) returns the new fields
set local role anon;
select pg_temp.check((select kind = 'image' and retires_at = date '2027-01-20' and price_unit = 'image' and unit_price > 0 and deployed = false
                        from public.model_catalog() where public_name = 'zz-c3a-image'), 'model_catalog returns kind, retirement date, price unit, unit price and deployed');
select pg_temp.check((select kind = 'chat' and price_unit = 'token' and unit_price is null and deployed from public.model_catalog() where public_name = 'gpt-5' limit 1), 'a chat model is a token route, deployed');
select pg_temp.check((select kind = 'embeddings' from public.model_catalog() where public_name = 'text-embedding-3-small' limit 1), 'the embedding model is listed as embeddings');
reset role;

do $$ begin raise notice 'CATALOG KIND C3A TESTS PASSED'; end $$;
rollback;
\echo CATALOG KIND C3A TESTS PASSED
