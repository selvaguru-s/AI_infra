-- Module 1.21c test: Amazon Bedrock credentials (region) and catalog routes. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.as_service() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  execute 'set local role service_role';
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1','a1@t.test'),('00000000-0000-0000-0000-0000000000a5','a5@t.test');
select org_id as org_a from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1' \gset
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id = '00000000-0000-0000-0000-0000000000a5');
delete from public.org_members where user_id = '00000000-0000-0000-0000-0000000000a5';
insert into public.org_members values (:'org_a','00000000-0000-0000-0000-0000000000a5','analyst');

-- ================= credentials: the region =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select id as b1, region as r1, key_hint as h1 from public.create_provider_credential(:'org_a', 'bedrock', 'aws', 'bedrock-api-key-SECRET1', null, 'eu-west-1') \gset
select pg_temp.check(:'r1' = 'eu-west-1' and :'h1' = '…RET1', 'an owner saves a Bedrock key with a region; the answer carries the region and only a hint of the key');
select pg_temp.check((select region from public.provider_credentials where id = :'b1') = 'eu-west-1', 'the region is readable by an admin');
select pg_temp.denied('select secret_id from public.provider_credentials', 'the secret reference stays unreadable');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''bedrock-api-key-X1234'')', :'org_a'), 'a Bedrock key without a region is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''bedrock-api-key-X1234'', null, ''evil.example.com'')', :'org_a'), 'a host instead of a region is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''bedrock-api-key-X1234'', null, ''us-east-1/../x'')', :'org_a'), 'a region with a path is refused', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''bedrock-api-key-X1234'', null, ''US-EAST-1'')', :'org_a'), 'upper case is not a region name', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''bedrock-api-key-X1234'', ''https://x.example.com'', ''us-east-1'')', :'org_a'), 'a base_url is not allowed for Bedrock', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''openai'', null, ''sk-region-on-openai-1'', null, ''us-east-1'')', :'org_a'), 'a region is only for Bedrock', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''mistral'', null, ''sk-unsupported-1234'')', :'org_a'), 'an unknown provider is still refused', '22023');
-- the old 5-argument call shape still works for the other providers (the dashboard and gateway use named arguments)
select id as o1 from public.create_provider_credential(p_org => :'org_a', p_provider => 'openai', p_label => 'x', p_secret => 'sk-test-OPENAI-abcd', p_base_url => null) \gset
select pg_temp.check(:'o1' is not null, 'the previous call shape still works for other providers');
-- one active key per org and provider: saving again revokes the old Bedrock key and deletes its secret
select id as b2 from public.create_provider_credential(:'org_a', 'bedrock', 'aws2', 'bedrock-api-key-SECRET2', null, 'us-east-1') \gset
select pg_temp.reset();
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a' and provider = 'bedrock' and revoked_at is null) = 1, 'a new Bedrock key replaces the old one');
select pg_temp.check((select revoked_at is not null and secret_id is null from public.provider_credentials where id = :'b1'), 'the old key is revoked and its secret reference removed');
select pg_temp.check(not exists (select 1 from vault.decrypted_secrets where decrypted_secret = 'bedrock-api-key-SECRET1'), 'the old secret is deleted from Vault');
-- table-level guards (even the owner of the table path cannot bypass them)
select pg_temp.denied(format('update public.provider_credentials set region = ''us-east-1'' where id = (select id from public.provider_credentials where org_id = %L and provider = ''openai'' and revoked_at is null)', :'org_a'), 'a region on a non-Bedrock row violates the constraint', '23514');
select pg_temp.denied(format('update public.provider_credentials set region = null where id = %L', :'b2'), 'an active Bedrock row cannot lose its region', '23514');
select pg_temp.denied(format('update public.provider_credentials set region = ''bad region'' where id = %L', :'b2'), 'the region format is a table constraint', '23514');

-- the gateway (service role) reads the decrypted key AND the region; nobody else
select pg_temp.as_service();
select pg_temp.check((select secret = 'bedrock-api-key-SECRET2' and region = 'us-east-1' and base_url is null from public.get_provider_credentials(:'org_a', 'bedrock')), 'the service role reads the Bedrock key and its region');
select pg_temp.check((select region is null from public.get_provider_credentials(:'org_a', 'openai')), 'other providers have no region');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a5');
select pg_temp.denied(format('select * from public.get_provider_credentials(%L, ''bedrock'')', :'org_a'), 'an analyst cannot read decrypted credentials');
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a') = 0, 'an analyst cannot even see credential metadata');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''bedrock'', null, ''bedrock-api-key-HACK1'', null, ''us-east-1'')', :'org_a'), 'an analyst cannot save a key');
select pg_temp.reset();

-- ================= catalog: Bedrock routes =================
select pg_temp.check((select count(*) from public.model_routes r join public.models m on m.id = r.model_id where r.provider = 'bedrock' and m.owner_org_id is null) = 10, 'ten Bedrock routes: 6 second routes and 4 Bedrock-only');
select pg_temp.check(not exists (
  select 1 from public.model_routes b join public.models m on m.id = b.model_id
  where b.provider = 'bedrock' and b.priority = 2 and not exists (select 1 from public.model_routes f where f.model_id = b.model_id and f.priority = 1 and f.provider <> 'bedrock')),
  'every priority-2 Bedrock route is a FALLBACK behind another provider (existing traffic is unchanged)');
select pg_temp.check(not exists (
  select 1 from public.model_routes b where b.provider = 'bedrock' and b.priority = 1 and exists (select 1 from public.model_routes o where o.model_id = b.model_id and o.provider <> 'bedrock' and o.enabled)),
  'a Bedrock-first model has no other provider');
select pg_temp.check((select array_agg(m.public_name order by m.public_name) from public.models m join public.model_routes r on r.model_id = m.id where r.provider = 'bedrock' and r.priority = 1)
  = array['amazon-nova-lite','amazon-nova-micro','amazon-nova-pro','mistral-large-2407'], 'Nova and Mistral Large (2407) are Bedrock-only');
select pg_temp.check((select every(r.verified_at is null) from public.model_routes r where r.provider = 'bedrock'), 'no Bedrock id or price is marked verified (they are placeholders)');
select pg_temp.check((select every(r.provider_model_id ~ '^[a-z0-9]+(\.[a-z0-9-]+)+(-v[0-9]+(:[0-9]+)?)?$' ) from public.model_routes r where r.provider = 'bedrock'), 'Bedrock model ids look like Bedrock ids');
select pg_temp.check((select every(m.capabilities @> '{"chat":true,"streaming":true}') from public.models m join public.model_routes r on r.model_id = m.id where r.provider = 'bedrock' and r.priority = 1), 'the new models can chat and stream');
select pg_temp.check((select count(*) from public.models where public_name = 'amazon-nova-pro' and owner_org_id is null and input_modalities @> '{image}') = 1, 'Nova Pro accepts images');
-- the new models have placeholder baseline scores (module 3.12a), like every other chat model
select pg_temp.check((select count(*) from (select distinct model from public.model_task_scores where org_id is null and model in ('amazon-nova-pro','amazon-nova-lite','amazon-nova-micro','mistral-large-2407')) x) = 4, 'every Bedrock-only model has baseline rows');
select pg_temp.check((select bool_and(not verified) from public.model_task_scores where org_id is null and model like 'amazon-nova-%'), 'their baselines are placeholders (not verified)');
select pg_temp.check((select count(*) from public.model_task_scores where org_id is null and model = 'amazon-nova-micro' and task = 'vision') = 0, 'no vision baseline for a text-only model');
-- model_routes (our cost) stays invisible to tenants
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.denied('select * from public.model_routes', 'tenants still cannot read our provider costs');
select pg_temp.reset();
rollback;
