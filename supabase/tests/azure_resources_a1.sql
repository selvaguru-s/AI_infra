-- Module A1 test: providers.adapter, creating an Azure resource as an operator, and the Foundry endpoint rule. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000a1001', 'pa-a1@t.test'), ('00000000-0000-0000-0000-0000000a1002', 'owner-a1@t.test'),
  ('00000000-0000-0000-0000-0000000a1003', 'nobody-a1@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000000a1001');
select org_id as org_o from public.org_members where user_id = '00000000-0000-0000-0000-0000000a1002' \gset

-- ================= the column
select pg_temp.check((select adapter from public.providers where id = 'azure-openai') = 'azure', 'azure-openai is served by the azure adapter');
select pg_temp.check((select count(*) from public.providers where adapter is not null) = 1, 'no other seeded provider has an adapter');
select pg_temp.denied('update public.providers set adapter = ''openai'' where id = ''azure-openai''', 'adapter only accepts azure', '23514');
select pg_temp.denied('insert into public.providers (id, display_name, badge, kind, adapter) values (''zz-x'', ''Z'', ''Z'', ''other'', ''azure'')',
  'a provider with an adapter must have kind built-in', '23514');

-- ================= an operator creates Azure resources; nobody else can
select pg_temp.as_user('00000000-0000-0000-0000-0000000a1003');
select pg_temp.denied('select public.platform_save_provider(''azure-eastus2'', ''{"display_name":"Azure East US 2","adapter":"azure"}'')', 'a normal user cannot create a provider');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000a1001');
select pg_temp.check((public.platform_save_provider('azure-eastus2', '{"display_name":"Azure East US 2","adapter":"azure"}') ->> 'adapter') = 'azure', 'an operator creates an azure-adapter provider');
select pg_temp.check((select kind from public.providers where id = 'azure-eastus2') = 'built-in', 'it is marked built-in (the gateway has code for it)');
select pg_temp.check((select badge from public.providers where id = 'azure-eastus2') = 'AZ', 'its badge defaults to the first two letters');
select pg_temp.check((public.platform_save_provider('azure-eastus2', '{"adapter":null,"display_name":"Azure US East 2"}') ->> 'adapter') = 'azure', 'the adapter cannot be changed afterwards');
select pg_temp.check((select display_name from public.providers where id = 'azure-eastus2') = 'Azure US East 2', 'but other fields can');
select pg_temp.denied('select public.platform_save_provider(''zz-bad'', ''{"display_name":"Bad","adapter":"openai"}'')', 'an unknown adapter is refused', '22023');
select pg_temp.check((public.platform_save_provider('zz-plain', '{"display_name":"Plain"}') ->> 'kind') = 'other' and (select adapter from public.providers where id = 'zz-plain') is null,
  'a provider without an adapter stays kind other, adapter null');
select pg_temp.reset();
select pg_temp.check((select count(*) from public.model_routes where provider = 'azure-eastus2') = 0, 'a new resource has no routes until an operator adds them');

-- ================= BYOK endpoint rule: openai, cognitiveservices and Foundry hosts
select pg_temp.as_user('00000000-0000-0000-0000-0000000a1002');
select pg_temp.check((select base_url from public.create_provider_credential(:'org_o', 'azure-openai', 'a', 'azurekey12345678', 'https://my-res.openai.azure.com')) = 'https://my-res.openai.azure.com', 'openai.azure.com accepted');
select pg_temp.check((select base_url from public.create_provider_credential(:'org_o', 'azure-openai', 'a', 'azurekey12345678', 'https://my-res.cognitiveservices.azure.com/')) = 'https://my-res.cognitiveservices.azure.com/', 'cognitiveservices.azure.com accepted');
select pg_temp.check((select base_url from public.create_provider_credential(:'org_o', 'azure-openai', 'a', 'azurekey12345678', 'https://my-res.services.ai.azure.com')) = 'https://my-res.services.ai.azure.com', 'Foundry services.ai.azure.com accepted');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://my-res.services.ai.azure.com.evil.com'')', :'org_o'), 'a Foundry look-alike suffix is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://services.ai.azure.com'')', :'org_o'), 'the bare Foundry domain (no resource name) is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://x.evil.azure.com'')', :'org_o'), 'other azure.com sub-domains are refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''http://my-res.services.ai.azure.com'')', :'org_o'), 'Foundry over plain http is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://my-res.services.ai.azure.com:8443'')', :'org_o'), 'Foundry with a port is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-eastus2'', null, ''azurekey12345678'', ''https://my-res.openai.azure.com'')', :'org_o'), 'a customer key is stored once, under azure-openai, not per resource', '22023');
select pg_temp.reset();

rollback;
\echo AZURE RESOURCES A1 TESTS PASSED
