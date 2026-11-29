-- Catalog admin, session A test: providers, change history, platform-admin functions, public model_catalog. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
-- The platform now serves Azure only (module Z0 switched the other providers off). This suite tests the GENERIC offer and provider functions with several
-- providers, so it switches them on here, inside its own transaction (rolled back at the end). Module Z5a/A1 replaces them with several Azure resources.
update public.providers set enabled = true;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
-- acts as a user by identity only (JWT claims), keeping the test's superuser role so the checks can read tables directly
create function pg_temp.as_admin(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
end $$;
create function pg_temp.as_anon() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  execute 'set local role anon';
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000ca001', 'pa@t.test'), ('00000000-0000-0000-0000-0000000ca002', 'nobody@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000000ca001');
select org_id as org_n from public.org_members where user_id = '00000000-0000-0000-0000-0000000ca002' \gset

-- ================= providers: seeded, readable by signed-in users, never writable directly, hidden from anon
select pg_temp.check((select count(*) from public.providers where kind = 'built-in') = 6, 'the six providers the gateway can call are seeded as built-in');
select pg_temp.check((select count(*) from public.model_routes r where not exists (select 1 from public.providers p where p.id = r.provider)) = 0, 'every existing route has a known provider');
select pg_temp.as_user('00000000-0000-0000-0000-0000000ca002');
select pg_temp.check((select count(*) from public.providers) = 6, 'a signed-in user can read providers');
select pg_temp.denied('insert into public.providers (id, display_name, badge) values (''x'', ''X'', ''X'')', 'no direct INSERT into providers');
select pg_temp.denied('update public.providers set enabled = false', 'no direct UPDATE of providers');
select pg_temp.denied('delete from public.providers', 'no direct DELETE of providers');
select pg_temp.denied('select * from public.catalog_changes', 'the history is not readable directly');
select pg_temp.denied('insert into public.catalog_changes (entity, row_id, label, action) values (''model'', ''x'', ''x'', ''insert'')', 'the history cannot be written directly');
select pg_temp.reset();
select pg_temp.as_anon();
select pg_temp.denied('select * from public.providers', 'anon cannot read providers');
select pg_temp.denied('select * from public.catalog_changes', 'anon cannot read the history');
select pg_temp.reset();

-- ================= every admin function refuses an ordinary user
select pg_temp.as_user('00000000-0000-0000-0000-0000000ca002');
select pg_temp.denied('select public.platform_save_provider(''x1'', ''{"display_name":"X"}'')', 'save_provider: platform admins only');
select pg_temp.denied('select public.platform_save_model(''x-model'', ''{"display_name":"X","context_length":1000}'')', 'save_model: platform admins only');
select pg_temp.denied('select public.platform_save_route(null, ''{}'')', 'save_route: platform admins only');
select pg_temp.denied('select public.platform_reorder_routes(''gpt-5'', ''{}'')', 'reorder_routes: platform admins only');
select pg_temp.denied('select public.platform_save_alias(''x-alias'', ''gpt-5'')', 'save_alias: platform admins only');
select pg_temp.denied('select public.platform_list_catalog()', 'list_catalog: platform admins only');
select pg_temp.denied('select * from public.platform_list_changes()', 'list_changes: platform admins only');
select pg_temp.denied('select public.platform_undo_change(1)', 'undo_change: platform admins only');
select pg_temp.reset();
select pg_temp.as_anon();
select pg_temp.denied('select public.platform_list_catalog()', 'anon cannot call the admin functions either');
select pg_temp.reset();

-- ================= the real role: a platform admin signed in as `authenticated` can call the public wrappers
select pg_temp.as_user('00000000-0000-0000-0000-0000000ca001');
select pg_temp.check((select jsonb_array_length(public.platform_list_catalog() -> 'providers')) >= 6, 'a signed-in platform admin can use the admin functions through the public wrappers');
select pg_temp.check((select count(*) from public.platform_list_changes(5)) <= 5, 'and read the history through the wrapper');
select pg_temp.denied('select * from public.catalog_changes', 'but even a platform admin cannot read the history table directly');
select pg_temp.denied('select * from public.model_routes', 'nor our provider costs directly');
select pg_temp.reset();

-- ================= as a platform admin (by identity)
select pg_temp.as_admin('00000000-0000-0000-0000-0000000ca001');
select coalesce(max(id), 0) as changes0 from public.platform_list_changes(200) \gset

-- ---- providers
select pg_temp.check((public.platform_save_provider('acme-ai', '{"display_name":"Acme AI","website":"https://acme.example.com"}') ->> 'kind') = 'other', 'a new provider is created; its kind is "other" (no gateway code yet)');
select pg_temp.check((select badge from public.providers where id = 'acme-ai') = 'AC', 'its badge defaults to the first two letters');
select pg_temp.check((public.platform_save_provider('acme-ai', '{"kind":"built-in","display_name":"Acme"}') ->> 'kind') = 'other', 'kind cannot be set from outside');
select pg_temp.check((select display_name from public.providers where id = 'acme-ai') = 'Acme', 'a provider is updated by sending only the changed fields');
select pg_temp.denied('select public.platform_save_provider(''Bad Id!'', ''{"display_name":"X"}'')', 'a bad provider id is refused', '22023');
select pg_temp.denied('select public.platform_save_provider(''no-name'', ''{}'')', 'a provider without a name is refused', '22023');
select pg_temp.denied('select public.platform_save_provider(''acme-ai'', ''{"badge":"toolong"}'')', 'a badge is 1-3 letters or digits', '23514');
select pg_temp.denied('select public.platform_save_provider(''acme-ai'', ''{"website":"http://insecure.example.com"}'')', 'a website must be https', '23514');

-- ---- models
select pg_temp.check((public.platform_save_model('zz-test-model', '{"display_name":"ZZ Test","vendor":"Acme","context_length":128000,"capabilities":{"chat":true,"tools":true}}') ->> 'public_name') = 'zz-test-model', 'a model is created');
select pg_temp.check((select input_modalities = array['text'] and status = 'active' and lifecycle = 'ga' and enabled from public.models where public_name = 'zz-test-model'), 'a new model gets sensible defaults');
select pg_temp.denied('select public.platform_save_model(''with/slash'', ''{"display_name":"X","context_length":1}'')', 'a model name with a slash is refused (the part before it names a provider)', '22023');
select pg_temp.denied('select public.platform_save_model(''BadName'', ''{"display_name":"X","context_length":1}'')', 'upper case is refused', '22023');
select pg_temp.denied('select public.platform_save_model(''zz-two'', ''{"display_name":"X"}'')', 'a new model needs a context length', '22023');
select pg_temp.denied('select public.platform_save_model(''zz-test-model'', ''{"capabilities":{"flying":true}}'')', 'unknown capabilities are refused', '22023');
select pg_temp.denied('select public.platform_save_model(''zz-test-model'', ''{"input_modalities":["smell"]}'')', 'unknown modalities are refused', '22023');
select pg_temp.denied('select public.platform_save_model(''zz-test-model'', ''{"status":"maybe"}'')', 'a bad status is refused by the table check', '23514');
select pg_temp.denied('select public.platform_save_model(''zz-test-model'', ''{"context_length":0}'')', 'a zero context length is refused by the table check', '23514');
select pg_temp.check((public.platform_save_model('zz-test-model', '{"description":"hello","max_output_tokens":4096,"input_modalities":["text","image"]}') ->> 'description') = 'hello', 'a model is updated by sending only the changed fields');
select pg_temp.check((select context_length = 128000 and vendor = 'Acme' and input_modalities = array['text','image'] from public.models where public_name = 'zz-test-model'), 'fields that were not sent stay as they were');

-- ---- routes (offers): one route at a time, by id
select (public.platform_save_route(null, '{"model":"zz-test-model","provider":"openai","provider_model_id":"zz-1","input_price":1,"output_price":2}') ->> 'id')::uuid as r1 \gset
select (public.platform_save_route(null, '{"model":"zz-test-model","provider":"bedrock","provider_model_id":"us.zz-v1:0","input_price":1.5,"output_price":3,"cached_input_price":0.5,"region":"us","verified":true}') ->> 'id')::uuid as r2 \gset
select (public.platform_save_route(null, '{"model":"zz-test-model","provider":"openai","provider_model_id":"zz-1-alt","input_price":9,"output_price":9}') ->> 'id')::uuid as r3 \gset
select pg_temp.check((select array_agg(priority order by priority) from public.model_routes where id in (:'r1', :'r2', :'r3')) = array[1,2,3], 'new offers are added at the end of the provider order (1, 2, 3)');
select pg_temp.check((select verified_at is null from public.model_routes where id = :'r1') and (select verified_at is not null from public.model_routes where id = :'r2'), 'a price is "checked" only when the admin says so');
select pg_temp.denied(format('select public.platform_save_route(null, %L)', '{"model":"zz-test-model","provider":"openai","provider_model_id":"zz-1","input_price":1,"output_price":2}'), 'the same provider model id twice for one model is refused', '23505');
select pg_temp.denied(format('select public.platform_save_route(null, %L)', '{"model":"zz-test-model","provider":"nope","provider_model_id":"zz-9","input_price":1,"output_price":2}'), 'an unknown provider is refused', '22023');
select pg_temp.denied(format('select public.platform_save_route(null, %L)', '{"model":"no-such-model","provider":"openai","provider_model_id":"zz-9","input_price":1,"output_price":2}'), 'an unknown model is refused', '22023');
select pg_temp.denied(format('select public.platform_save_route(null, %L)', '{"model":"zz-test-model","provider":"openai","provider_model_id":"zz-9","input_price":-1,"output_price":2}'), 'a negative price is refused', '22023');
select pg_temp.denied(format('select public.platform_save_route(null, %L)', '{"model":"zz-test-model","provider":"openai","provider_model_id":"zz-9"}'), 'a new offer needs both prices', '22023');
select pg_temp.denied(format('select public.platform_save_route(null, %L)', '{"model":"zz-test-model","provider":"openai","provider_model_id":"bad id with spaces","input_price":1,"output_price":2}'), 'a model id with spaces is refused', '22023');
select pg_temp.denied(format('select public.platform_save_route(%L, %L)', :'r1', '{"provider":"bedrock"}'), 'the provider of an offer cannot be changed', '22023');
select pg_temp.denied(format('select public.platform_save_route(%L, %L)', gen_random_uuid(), '{"input_price":1}'), 'an unknown offer is refused', '22023');
select pg_temp.denied(format('select public.platform_save_route(%L, %L)', :'r1', '{"region":"Bad Region"}'), 'a bad region is refused', '22023');
-- editing one offer never touches the others of the same provider (the old price function changed all of them)
select public.platform_save_route(:'r1', '{"input_price":4,"output_price":8}') is not null as _;
select pg_temp.check((select input_price = 4 and output_price = 8 from public.model_routes where id = :'r1') and (select input_price = 9 from public.model_routes where id = :'r3'), 'editing one offer leaves another offer of the same provider alone');
select pg_temp.check((select verified_at is null from public.model_routes where id = :'r1'), 'a changed price is not "checked" any more');
select public.platform_save_route(:'r2', '{"input_price":1.5,"output_price":3,"enabled":false}') is not null as _;
select pg_temp.check((select verified_at is not null and not enabled from public.model_routes where id = :'r2'), 'switching an offer off keeps its checked mark when the price did not change');
select public.platform_save_route(:'r1', '{"verified":true}') is not null as _;
select pg_temp.check((select verified_at is not null from public.model_routes where id = :'r1'), 'the admin can mark a price as checked');
select public.platform_save_route(:'r2', '{"enabled":true}') is not null as _;

-- ---- reorder: the order is the failover order
select pg_temp.check((public.platform_reorder_routes('zz-test-model', array[:'r3', :'r1', :'r2']::uuid[]) -> 0 ->> 'id') = :'r3', 'reorder returns the new order');
select pg_temp.check((select array_agg(id order by priority) from public.model_routes where model_id = (select id from public.models where public_name = 'zz-test-model')) = array[:'r3', :'r1', :'r2']::uuid[], 'priorities follow the new order');
select pg_temp.check((select array_agg(priority order by priority) from public.model_routes where model_id = (select id from public.models where public_name = 'zz-test-model')) = array[1,2,3], 'priorities are exactly 1..n (no gaps, no leftovers)');
select pg_temp.denied(format('select public.platform_reorder_routes(%L, array[%L, %L]::uuid[])', 'zz-test-model', :'r1', :'r2'), 'a reorder must list every offer', '22023');
select pg_temp.denied(format('select public.platform_reorder_routes(%L, array[%L, %L, %L]::uuid[])', 'zz-test-model', :'r1', :'r1', :'r2'), 'a reorder cannot repeat an offer', '22023');
select pg_temp.denied(format('select public.platform_reorder_routes(%L, array[%L, %L, %L]::uuid[])', 'zz-test-model', :'r1', :'r2', gen_random_uuid()), 'a reorder cannot include another model''s offer', '22023');
select pg_temp.check((select count(*) from public.platform_list_changes(200) where entity = 'model' and action = 'reorder' and label like 'zz-test-model%') = 1 and (select count(*) from public.platform_list_changes(200) where entity = 'route' and action = 'reorder') = 0, 'one history entry for the whole reorder (not one per offer, and no leftovers from the temporary move)');

-- ---- aliases
select pg_temp.check((public.platform_save_alias('zz-nickname', 'zz-test-model') ->> 'model') = 'zz-test-model', 'an alias is created');
select pg_temp.denied('select public.platform_save_alias(''zz-test-model'', ''zz-test-model'')', 'an alias cannot reuse a model name', '22023');
select pg_temp.denied('select public.platform_save_alias(''with/slash'', ''zz-test-model'')', 'an alias with a slash is refused', '22023');
select pg_temp.denied('select public.platform_save_alias(''zz-other'', ''no-such-model'')', 'an alias for an unknown model is refused', '22023');
select pg_temp.denied('select public.platform_save_model(''zz-nickname'', ''{"display_name":"X","context_length":1}'')', 'a new model cannot reuse an alias name', '22023');
select public.platform_save_alias('zz-nickname', 'zz-test-model', false) is not null as _;
select pg_temp.check((select not enabled from public.model_aliases where alias = 'zz-nickname'), 'an alias is switched off, not deleted');
select public.platform_save_alias('zz-nickname', 'zz-test-model', true) is not null as _;

-- ---- the whole catalog for the admin page
select pg_temp.check((select (jsonb_typeof(c -> 'providers') = 'array') and (jsonb_typeof(c -> 'models') = 'array') and (jsonb_typeof(c -> 'routes') = 'array') and (jsonb_typeof(c -> 'aliases') = 'array') from (select public.platform_list_catalog() c) x), 'list_catalog returns providers, models, routes and aliases');
select pg_temp.check((select exists (select 1 from jsonb_array_elements(public.platform_list_catalog() -> 'routes') r where r ->> 'id' = :'r1' and r ->> 'model' = 'zz-test-model')), 'list_catalog includes route ids');

-- ---- the public catalog: route id, provider name and badge; switched-off things are hidden
select pg_temp.reset();
select pg_temp.as_anon();
select pg_temp.check((select count(*) from public.model_catalog() where public_name = 'zz-test-model') = 3, 'anon sees the three offers of the new model');
select pg_temp.check((select bool_and(route_id is not null and provider_name is not null and provider_badge is not null) from public.model_catalog() where public_name = 'zz-test-model'), 'every row carries route_id, provider_name and provider_badge');
select pg_temp.check((select provider_name = 'Amazon Bedrock' and provider_badge = 'AWS' from public.model_catalog() where public_name = 'zz-test-model' and provider = 'bedrock'), 'Bedrock shows as "Amazon Bedrock" with the AWS badge');
select pg_temp.check((select every(priority in (1, 2, 3)) from public.model_catalog() where public_name = 'zz-test-model'), 'priorities are exposed for the failover order');
select pg_temp.reset();
select pg_temp.as_admin('00000000-0000-0000-0000-0000000ca001');
select public.platform_save_provider('bedrock', '{"enabled":false}') is not null as _;
select pg_temp.reset();
select pg_temp.as_anon();
select pg_temp.check((select count(*) from public.model_catalog() where provider = 'bedrock') = 0, 'a switched-off provider disappears from the public catalog');
select pg_temp.reset();
select pg_temp.as_admin('00000000-0000-0000-0000-0000000ca001');
select public.platform_save_provider('bedrock', '{"enabled":true}') is not null as _;
select public.platform_save_model('zz-test-model', '{"enabled":false}') is not null as _;
select pg_temp.reset();
select pg_temp.as_anon();
select pg_temp.check((select count(*) from public.model_catalog() where public_name = 'zz-test-model') = 0, 'a switched-off model disappears from the public catalog');
select pg_temp.reset();
select pg_temp.as_admin('00000000-0000-0000-0000-0000000ca001');
select public.platform_save_model('zz-test-model', '{"enabled":true}') is not null as _;

-- ================= history
select pg_temp.check((select max(id) from public.platform_list_changes(200)) > :changes0, 'changes were recorded');
select pg_temp.check((select count(*) from public.platform_list_changes(200) where actor_email = 'pa@t.test') >= 10, 'each change names the admin who made it');
select pg_temp.check((select before is null and after ->> 'public_name' = 'zz-test-model' from public.platform_list_changes(200) where entity = 'model' and action = 'insert' and label = 'zz-test-model' limit 1), 'an insert has no "before" and the full row as "after"');
select pg_temp.check((select (before ->> 'input_price')::numeric = 1 and (after ->> 'input_price')::numeric = 4 from public.platform_list_changes(200) where entity = 'route' and action = 'update' and row_id = :'r1' order by id limit 1), 'an update keeps the row before and after');
select pg_temp.check((select count(*) from public.platform_list_changes(200) where entity = 'route' and action = 'disable' and row_id = :'r2') = 1 and (select count(*) from public.platform_list_changes(200) where entity = 'route' and action = 'enable' and row_id = :'r2') = 1, 'switching on and off are recorded as enable / disable');
select pg_temp.check((select count(*) from public.platform_list_changes(3)) = 3 and (select count(*) from public.platform_list_changes(0)) = 1 and (select count(*) from public.platform_list_changes(100000)) <= 200, 'the limit is clamped to 1..200');
select max(id) as top from public.platform_list_changes(200) \gset
select pg_temp.check((select max(id) < :top from public.platform_list_changes(200, :top)), 'paging by id returns older entries only');
select pg_temp.check((select array_agg(id order by id desc) = array_agg(id) from public.platform_list_changes(200)), 'newest first');

-- tenant-owned models are not platform-managed and are not logged
select pg_temp.reset();
select count(*) as before_tenant from public.catalog_changes \gset
insert into public.models (public_name, display_name, owner_org_id, context_length) values ('tenant-ft-1', 'Tenant model', :'org_n', 1000);
select pg_temp.check((select count(*) from public.catalog_changes) = :before_tenant, 'a tenant-owned model is not written to the platform history');
select pg_temp.as_admin('00000000-0000-0000-0000-0000000ca001');

-- ================= undo
select public.platform_save_model('zz-test-model', '{"description":"first wording"}') is not null as _;
select public.platform_save_model('zz-test-model', '{"description":"second wording"}') is not null as _;
select id as c_desc2 from public.platform_list_changes(200) where entity = 'model' and label = 'zz-test-model' and action = 'update' and after ->> 'description' = 'second wording' \gset
select id as c_desc1 from public.platform_list_changes(200) where entity = 'model' and label = 'zz-test-model' and action = 'update' and after ->> 'description' = 'first wording' \gset
select pg_temp.denied(format('select public.platform_undo_change(%s)', :c_desc1), 'an old change cannot be undone once a newer change touched the row', 'P0001');
select public.platform_undo_change(:c_desc2) is not null as _;
select pg_temp.check((select description = 'first wording' from public.models where public_name = 'zz-test-model'), 'undo restores the value from before the change');
select pg_temp.check((select note = 'undo of change #' || :c_desc2 from public.platform_list_changes(5) where entity = 'model' and action = 'update' order by id desc limit 1), 'the undo is itself recorded, with a note');
select public.platform_undo_change(:c_desc1) is not null as _;
select pg_temp.check((select description = 'hello' from public.models where public_name = 'zz-test-model'), 'now the older change can be undone too');
-- undo of a price change restores the price and the checked mark
select id as c_price from public.platform_list_changes(200) where entity = 'route' and row_id = :'r3' and action = 'insert' \gset
select public.platform_save_route(:'r3', '{"input_price":11,"output_price":12}') is not null as _;
select id as c_price2 from public.platform_list_changes(200) where entity = 'route' and row_id = :'r3' and action = 'update' order by id desc limit 1 \gset
select public.platform_undo_change(:c_price2) is not null as _;
select pg_temp.check((select input_price = 9 and output_price = 9 from public.model_routes where id = :'r3'), 'undo restores an offer''s prices');
-- undo of a creation switches it off (nothing is deleted)
select id as c_ins from public.platform_list_changes(200) where entity = 'provider' and row_id = 'acme-ai' and action = 'insert' \gset
select pg_temp.denied(format('select public.platform_undo_change(%s)', :c_ins), 'the provider was edited after it was created: undo the newer change first', 'P0001');
select public.platform_save_provider('acme2', '{"display_name":"Acme 2"}') is not null as _;
select id as c_ins2 from public.platform_list_changes(200) where entity = 'provider' and row_id = 'acme2' and action = 'insert' \gset
select public.platform_undo_change(:c_ins2) is not null as _;
select pg_temp.check((select not enabled from public.providers where id = 'acme2'), 'undoing a creation switches it off');
select pg_temp.check((select count(*) from public.providers where id = 'acme2') = 1, '... and deletes nothing');
-- undo of a reorder restores the old order, and is refused when the order changed again
select id as c_re from public.platform_list_changes(200) where entity = 'model' and action = 'reorder' and label like 'zz-test-model%' order by id limit 1 \gset
select public.platform_undo_change(:c_re) is not null as _;
select pg_temp.check((select array_agg(id order by priority) from public.model_routes where model_id = (select id from public.models where public_name = 'zz-test-model')) = array[:'r1', :'r2', :'r3']::uuid[], 'undo of a reorder restores the previous order');
select public.platform_reorder_routes('zz-test-model', array[:'r2', :'r3', :'r1']::uuid[]) is not null as _;
select pg_temp.denied(format('select public.platform_undo_change(%s)', :c_re), 'a reorder cannot be undone after the order changed again', 'P0001');
select pg_temp.denied('select public.platform_undo_change(999999999)', 'an unknown change is refused', '22023');

-- ================= constraints that hold even for the service role
select pg_temp.reset();
select pg_temp.denied(format('insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price) values (%L, ''ghost'', ''x'', 50, 1, 1)', (select id from public.models where public_name = 'zz-test-model')), 'a route needs a known provider (foreign key)', '23503');
select pg_temp.denied('insert into public.models (public_name, display_name, context_length) values (''has/slash'', ''X'', 1)', 'a public model name cannot contain a slash (table check)', '23514');
select pg_temp.denied('insert into public.model_aliases (alias, model_id) select ''al/ias'', id from public.models limit 1', 'an alias cannot contain a slash (table check)', '23514');
-- the older price function still works (and is logged by the trigger)
select pg_temp.as_admin('00000000-0000-0000-0000-0000000ca001');
select coalesce(max(id), 0) as before_old from public.platform_list_changes(200) \gset
select public.platform_set_route_price('zz-test-model', 'bedrock', 2, 4, null);
select pg_temp.check((select max(id) from public.platform_list_changes(200)) > :before_old, 'the older platform_set_route_price is still logged');
select pg_temp.reset();
rollback;
\echo CATALOG ADMIN A TESTS PASSED
