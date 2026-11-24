-- Module C3b test: the imported Foundry models exist, none of them can be called yet, what already served is untouched, and the planned list shows them.
-- Read only (one transaction, rolled back).
\set ON_ERROR_STOP on
begin;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;

-- "imported" = a public model whose only route is switched off and not deployed
create temp view imported as
select m.id as model_id, m.public_name, m.kind, m.capabilities, r.id as route_id, r.provider_model_id, r.priority, r.region, r.verified_at, r.price_unit
  from public.models m join public.model_routes r on r.model_id = m.id
 where m.owner_org_id is null and not r.enabled and r.deployed_at is null and r.provider = 'azure-openai';

grant select on imported to anon;
select pg_temp.check((select count(*) from imported) > 50, 'a Foundry import is there (more than 50 models waiting for a deployment)');
select pg_temp.check(not exists (select 1 from imported where verified_at is not null), 'no imported price counts as verified');
select pg_temp.check(not exists (select 1 from imported where priority <> 1 or region <> 'global'), 'imported routes are priority 1, global');
select pg_temp.check(not exists (select 1 from imported i where (select count(*) from public.model_routes r where r.model_id = i.model_id) <> 1), 'an imported model has exactly one route');

-- nothing imported is callable
select pg_temp.check(not exists (select 1 from public.model_routes where enabled and deployed_at is null), 'every enabled route is deployed');
select pg_temp.check(not exists (select 1 from public.model_routes r join public.models m on m.id = r.model_id where r.enabled and m.kind not in ('chat', 'embeddings')), 'no enabled route belongs to a kind the gateway cannot serve');
select count(*) as n_imported from imported where model_id in (select id from public.models where enabled) \gset
set local role anon;
select pg_temp.check(not exists (select 1 from public.model_catalog() c join imported i on i.public_name = c.public_name), 'the callable public catalog lists no imported model');
select pg_temp.check((select count(*) from public.model_catalog_planned()) = :n_imported, 'the planned list shows every imported model, signed out too');
select pg_temp.check(not exists (select 1 from public.model_catalog_planned() where deployed or price_verified), 'a planned route is not deployed and its price is not verified');
reset role;

-- kinds and capabilities
select pg_temp.check(not exists (select 1 from imported where kind not in ('chat', 'embeddings') and (capabilities ->> 'chat' = 'true' or capabilities ->> 'embeddings' = 'true')), 'imported non-chat kinds have no chat or embedding capability');
select pg_temp.check(not exists (select 1 from imported where kind = 'chat' and (capabilities ->> 'chat' is distinct from 'true')), 'imported chat models can chat');
select pg_temp.check(not exists (select 1 from imported where kind = 'embeddings' and (capabilities ->> 'embeddings' is distinct from 'true' or capabilities ->> 'chat' = 'true')), 'imported embedding models only embed');
select pg_temp.check((select kind from public.models where public_name = 'gpt-image-2' and owner_org_id is null) = 'image', 'gpt-image-2 is an image model');
select pg_temp.check((select r.price_unit from public.model_routes r join public.models m on m.id = r.model_id where m.public_name = 'whisper' and m.owner_org_id is null) = 'hour', 'whisper is priced per hour');
select pg_temp.check((select r.price_unit from public.model_routes r join public.models m on m.id = r.model_id where m.public_name = 'flux.2-pro' and m.owner_org_id is null) = 'image', 'flux.2-pro is priced per image');

-- deployment name = the page's spelling of the model id
select pg_temp.check((select provider_model_id from imported where public_name = 'kimi-k2.6') = 'Kimi-K2.6', 'the deployment name keeps the page spelling (Kimi-K2.6)');

-- what already served is untouched
select pg_temp.check((select count(*) from public.model_routes where enabled) = 35, 'the 35 routes that served before the import still serve');
select pg_temp.check((select count(*) from public.models m where owner_org_id is null and enabled and exists (select 1 from public.model_routes r where r.model_id = m.id and r.enabled)) = 35, 'the callable models are the same 35');
select pg_temp.check((select input_price = 1.25 and output_price = 10 from public.model_routes r join public.models m on m.id = r.model_id where m.public_name = 'gpt-5' and r.enabled), 'gpt-5 keeps its price');

-- the model our catalog already had under another name
select pg_temp.check((select m.public_name from public.model_aliases a join public.models m on m.id = a.model_id where a.alias = 'llama-4-maverick-17b-128e-instruct-fp8') = 'llama-4-maverick', 'the list name of Llama 4 Maverick is an alias of the existing model');
select pg_temp.check(not exists (select 1 from public.models where public_name = 'llama-4-maverick-17b-128e-instruct-fp8'), 'no duplicate Llama 4 Maverick model');

-- baseline scores for the imported chat models
select pg_temp.check(not exists (select 1 from public.models m where m.owner_org_id is null and m.enabled and m.capabilities ->> 'chat' = 'true'
    and not exists (select 1 from public.model_task_scores s where s.org_id is null and s.model = m.public_name)), 'every enabled chat model has baseline scores');
select pg_temp.check(not exists (select 1 from public.model_task_scores s join imported i on i.public_name = s.model where s.org_id is null and (s.verified or s.note is null)), 'imported baselines are placeholders (not verified, with a note)');

do $$ begin raise notice 'FOUNDRY IMPORT C3B TESTS PASSED'; end $$;
rollback;
\echo FOUNDRY IMPORT C3B TESTS PASSED
