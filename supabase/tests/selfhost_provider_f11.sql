-- Module F11 test: self-hosted (vLLM) providers serve only customers' own models. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005300a1', 'sh-owner@t.test'), ('00000000-0000-0000-0000-0000005300c1', 'sh-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005300c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005300a1' \gset

-- ---- who can create one, and what its id must look like
select pg_temp.as_user('00000000-0000-0000-0000-0000005300a1');
select pg_temp.denied($q$select public.platform_save_provider('selfhost-t1', '{"display_name":"GPU 1","adapter":"selfhost"}')$q$, 'a customer cannot create a provider');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005300c1');
select pg_temp.check((select r ->> 'adapter' = 'selfhost' and r ->> 'kind' = 'built-in' and r ->> 'id' = 'selfhost-t1' from (select public.platform_save_provider('selfhost-t1', '{"display_name":"GPU 1","adapter":"selfhost"}') r) x), 'the operator creates a self-hosted provider');
select pg_temp.denied($q$select public.platform_save_provider('gpu1', '{"display_name":"GPU","adapter":"selfhost"}')$q$, 'a self-hosted id must start with selfhost-', '22023');
select pg_temp.denied($q$select public.platform_save_provider('selfhost-', '{"display_name":"GPU","adapter":"selfhost"}')$q$, 'it needs a name after selfhost-', '22023');
select pg_temp.denied($q$select public.platform_save_provider('selfhost-x', '{"display_name":"Not self-hosted","adapter":"azure"}')$q$, 'an Azure provider cannot take a selfhost- id', '22023');
select pg_temp.denied($q$select public.platform_save_provider('selfhost-y', '{"display_name":"Plain"}')$q$, 'a provider without an adapter cannot take a selfhost- id', '22023');
select pg_temp.denied($q$select public.platform_save_provider('vllm-1', '{"display_name":"GPU","adapter":"vllm"}')$q$, 'only azure and selfhost are adapters', '22023');
select pg_temp.check((select r ->> 'adapter' = 'azure' from (select public.platform_save_provider('azure-f11test', '{"display_name":"Azure test","adapter":"azure"}') r) x), 'Azure providers can still be created');
select pg_temp.check((select r ->> 'adapter' = 'selfhost' from (select public.platform_save_provider('selfhost-t1', '{"display_name":"GPU 1 renamed","adapter":"azure","notes":"x"}') r) x), 'the adapter is set on creation only (an edit cannot change it)');
reset role;

-- ---- routes: only for a customer's own model
insert into public.models (public_name, display_name, context_length) values ('f11-public', 'F11 public', 8192) returning id as pub \gset
insert into public.models (public_name, display_name, context_length, owner_org_id) values ('f11-private', 'F11 private', 8192, :'org') returning id as priv \gset
select pg_temp.denied(format($f$insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price) values (%L, 'selfhost-t1', 'm', 1, 0.1, 0.2)$f$, :'pub'),
  'a public model cannot get a route on a self-hosted provider', '23514');
insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price) values (:'priv', 'selfhost-t1', 'my-lora', 1, 0.1, 0.2) returning id as rt \gset
select pg_temp.check(exists (select 1 from public.model_routes where id = :'rt'), 'a private model gets a route on a self-hosted provider');
insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price) values (:'pub', 'azure-f11test', 'f11', 1, 0.1, 0.2);
select pg_temp.check(true, 'a public model still gets Azure routes');
select pg_temp.denied(format($f$update public.model_routes set provider = 'selfhost-t1' where model_id = %L$f$, :'pub'), 'a public route cannot be moved to a self-hosted provider', '23514');
select pg_temp.denied(format($f$update public.model_routes set model_id = %L where id = %L$f$, :'pub', :'rt'), 'a self-hosted route cannot be moved to a public model', '23514');
select pg_temp.denied(format($f$update public.models set owner_org_id = null where id = %L$f$, :'priv'), 'a model with a self-hosted route cannot become public', '23514');
select pg_temp.denied($q$update public.providers set adapter = 'selfhost' where id = 'azure-f11test'$q$, 'a provider that public models route to cannot become self-hosted', '23514');
select pg_temp.check((select count(*) = 0 from public.model_routes where model_id = :'pub' and provider like 'selfhost-%'), 'no public model routes to a self-hosted provider');
-- the same rule through the operator's own route editor
select pg_temp.as_user('00000000-0000-0000-0000-0000005300c1');
select pg_temp.denied($f$select public.platform_save_route(null, '{"model":"f11-public","provider":"selfhost-t1","provider_model_id":"x","input_price":1,"output_price":1}')$f$,
  'the operator route editor cannot put a public model on a self-hosted provider', '23514');
reset role;

-- ---- customers cannot keep a key for a self-hosted provider
select pg_temp.denied(format($f$insert into public.provider_credentials (org_id, provider, key_hint) values (%L, 'selfhost-t1', 'abcd')$f$, :'org'), 'a customer key cannot be stored for a self-hosted provider', '22023');
do $$ begin raise notice 'F11 SELFHOST PROVIDER TESTS PASSED'; end $$;
rollback;
