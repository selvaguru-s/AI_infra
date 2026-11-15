-- Public model catalog test: anon access, customer prices with the right markup, no cost columns, org models stay private.
\set ON_ERROR_STOP on
begin;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000c1', 'cat-owner@t.test'), ('00000000-0000-0000-0000-0000000000c2', 'cat-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000000000c1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000000000c2' \gset
update public.billing_settings set default_markup_pct = 10 where id = 1;
update public.org_billing set markup_pct = 50 where org_id = :'org';
-- an org-private model, owned by `org`
insert into public.models (public_name, owner_org_id, display_name, context_length, capabilities) values ('acme/secret-ft', :'org', 'Acme fine-tune', 8000, '{"chat":true}');
insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price)
  select id, 'openai', 'ft:gpt-x:acme', 1, 2, 4 from public.models where public_name = 'acme/secret-ft';

-- signed out
set local role anon;
select pg_temp.check((select count(*) > 0 from public.model_catalog()), 'a signed-out visitor can browse the catalog');
select pg_temp.check((select bool_and(markup_pct = 10) from public.model_catalog()), 'signed out: platform default markup');
select pg_temp.check((select input_price from public.model_catalog() where public_name = 'gpt-5' and provider = 'openai') = 1.375, 'gpt-5 $1.25 cost + 10% = $1.375');
select pg_temp.check((select count(*) from public.model_catalog() where public_name = 'acme/secret-ft') = 0, 'org-private models are not public');
select pg_temp.check((select count(*) from public.model_catalog(:'org') where public_name = 'acme/secret-ft') = 0, 'passing an org id while signed out reveals nothing');
select pg_temp.check((select bool_and(markup_pct = 10) from public.model_catalog(:'org')), 'signed out with an org id: still the default markup');
reset role;

-- a member of org
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c1');
select pg_temp.check((select input_price from public.model_catalog(:'org') where public_name = 'gpt-5' and provider = 'openai') = 1.875, 'member: own 50% markup ($1.25 -> $1.875)');
select pg_temp.check((select count(*) from public.model_catalog(:'org') where public_name = 'acme/secret-ft') = 1, 'member sees their org''s own model');
reset role;

-- a member of another org asking for org's catalog
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c2');
select pg_temp.check((select count(*) from public.model_catalog(:'org') where public_name = 'acme/secret-ft') = 0, 'a stranger cannot see another org''s model');
select pg_temp.check((select bool_and(markup_pct = 10) from public.model_catalog(:'org')), 'a stranger cannot read another org''s negotiated markup');
reset role;

-- shape: nothing that reveals the provider's model id
select pg_temp.check(not exists (select 1 from information_schema.routines r join information_schema.parameters p on p.specific_name = r.specific_name
  where r.routine_schema = 'public' and r.routine_name = 'model_catalog' and p.parameter_name = 'provider_model_id'), 'provider_model_id is never returned');
set local role anon;
select pg_temp.check((select count(*) from information_schema.routines where routine_schema = 'private') = 0 or not has_schema_privilege('anon', 'private', 'USAGE'), 'anon still has no access to the private schema');
reset role;
do $$ begin raise notice 'MODEL CATALOG TESTS PASSED'; end $$;
rollback;
