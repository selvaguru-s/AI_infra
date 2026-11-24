-- Module Z5a test: after the Azure-only catalog migration no enabled route belongs to a non-Azure provider, no enabled public
-- model is left without an enabled route, and the removed models and their aliases are switched off. Read only.
\set ON_ERROR_STOP on
begin;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;

select pg_temp.check(not exists (select 1 from public.model_routes r where r.enabled
    and not exists (select 1 from public.providers p where p.id = r.provider and p.adapter = 'azure')), 'no enabled route belongs to a non-Azure provider');
-- an enabled model may wait without an enabled route only when it was imported (C3b): it has routes and none of them was ever deployed
select pg_temp.check(not exists (select 1 from public.models m where m.owner_org_id is null and m.enabled
    and not exists (select 1 from public.model_routes r where r.model_id = m.id and r.enabled)
    and (not exists (select 1 from public.model_routes r where r.model_id = m.id) or exists (select 1 from public.model_routes r where r.model_id = m.id and r.deployed_at is not null))),
  'no enabled public model is left without an enabled route (imports still waiting for a deployment excepted)');
select pg_temp.check((select count(*) from public.models where owner_org_id is null and public_name ~ '^(claude-|gemini-|amazon-nova-|deepseek-chat|deepseek-reasoner|mistral-large-2407)' and enabled) = 0,
  'the removed models are switched off');
select pg_temp.check(not exists (select 1 from public.model_aliases a join public.models m on m.id = a.model_id where a.enabled and not m.enabled), 'no enabled alias points at a switched-off model');
select pg_temp.check((select count(*) from public.models where owner_org_id is null and enabled) > 0 and
  (select count(*) from public.model_routes where enabled) > 0, 'the Azure catalog is still there');
select pg_temp.check(exists (select 1 from public.models where public_name = 'gpt-5' and enabled) and exists (select 1 from public.model_aliases a join public.models m on m.id = a.model_id where m.public_name = 'gpt-4.1' and a.alias = 'gpt-4.1-latest' and a.enabled), 'Azure models and their aliases stay on');

do $$ begin raise notice 'AZURE ONLY Z5A TESTS PASSED'; end $$;
rollback;
\echo AZURE ONLY Z5A TESTS PASSED
