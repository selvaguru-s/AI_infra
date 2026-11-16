-- Module 3.4a test: semantic cache storage (isolation, threshold, expiry, cap, permissions). One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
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

-- a unit vector pointing mostly at dimension a, with weight w on dimension b (cos(vec(a,b,w), vec(a)) = 1/sqrt(1+w^2))
create function pg_temp.vec(a int, b int default 1, w float8 default 0) returns text language sql as $$
  select '[' || string_agg(case when i = a then (1 / sqrt(1 + w * w))::text when i = b and b <> a then (w / sqrt(1 + w * w))::text else '0' end, ',' order by i) || ']'
  from generate_series(1, 512) i $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003400a1', 'sc-owner@t.test'), ('00000000-0000-0000-0000-0000003400b1', 'sc-other@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003400a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003400b1' \gset
insert into public.projects (org_id, name) values (:'org', 'sc-proj') returning id as proj \gset
insert into public.projects (org_id, name) values (:'org', 'sc-proj2') returning id as proj2 \gset
insert into public.projects (org_id, name) values (:'other', 'sc-other') returning id as other_proj \gset

set local role service_role;
select public.semantic_store(:'org', :'proj', 'gpt-5-mini', '', repeat('a', 32), pg_temp.vec(1), '{"answer":"reset it in Settings"}', 'openai', 12, 8, 0.0002, 3600) as e1 \gset
-- the same question in another project, another org, another model, another system prompt: separate namespaces
select public.semantic_store(:'org', :'proj2', 'gpt-5-mini', '', repeat('a', 32), pg_temp.vec(1), '{"answer":"PROJECT 2"}', 'openai', 1, 1, 0, 3600);
select public.semantic_store(:'other', :'other_proj', 'gpt-5-mini', '', repeat('a', 32), pg_temp.vec(1), '{"answer":"OTHER ORG"}', 'openai', 1, 1, 0, 3600);
select public.semantic_store(:'org', :'proj', 'gpt-5', '', repeat('a', 32), pg_temp.vec(1), '{"answer":"OTHER MODEL"}', 'openai', 1, 1, 0, 3600);
select public.semantic_store(:'org', :'proj', 'gpt-5-mini', repeat('9', 32), repeat('a', 32), pg_temp.vec(1), '{"answer":"OTHER SYSTEM PROMPT"}', 'openai', 1, 1, 0, 3600);

-- a rephrased question (cosine 0.995) hits the right entry, and only that one
select * from public.semantic_lookup(:'org', :'proj', 'gpt-5-mini', '', pg_temp.vec(1, 2, 0.1), 0.95) \gset hit_
select pg_temp.check(:'hit_response'::jsonb ->> 'answer' = 'reset it in Settings' and :'hit_similarity'::float8 between 0.99 and 0.996
                     and :'hit_cost_usd'::numeric = 0.0002 and :'hit_provider' = 'openai', 'a similar question hits its own namespace''s entry');
select pg_temp.check((select hits = 1 and last_hit_at is not null from public.semantic_cache where id = :'e1'), 'the hit is counted');
-- threshold
select pg_temp.check((select count(*) from public.semantic_lookup(:'org', :'proj', 'gpt-5-mini', '', pg_temp.vec(1, 2, 0.5), 0.95)) = 0, 'cosine 0.89 is below 0.95: no hit');
select pg_temp.check((select count(*) from public.semantic_lookup(:'org', :'proj', 'gpt-5-mini', '', pg_temp.vec(1, 2, 0.5), 0.85)) = 1, 'a lower threshold accepts it');
select pg_temp.check((select count(*) from public.semantic_lookup(:'org', :'proj', 'gpt-5-mini', '', pg_temp.vec(7), 0.5)) = 0, 'an unrelated question never hits');
-- isolation: every other namespace answers with its own entry or nothing
select pg_temp.check((select response ->> 'answer' from public.semantic_lookup(:'org', :'proj2', 'gpt-5-mini', '', pg_temp.vec(1), 0.95)) = 'PROJECT 2', 'another project gets its own answer');
select pg_temp.check((select response ->> 'answer' from public.semantic_lookup(:'other', :'other_proj', 'gpt-5-mini', '', pg_temp.vec(1), 0.95)) = 'OTHER ORG', 'another org gets its own answer');
select pg_temp.check((select count(*) from public.semantic_lookup(:'other', :'proj', 'gpt-5-mini', '', pg_temp.vec(1), 0.95)) = 0, 'another org asking with OUR project id finds nothing');
select pg_temp.check((select response ->> 'answer' from public.semantic_lookup(:'org', :'proj', 'gpt-5', '', pg_temp.vec(1), 0.95)) = 'OTHER MODEL', 'models are separate');
select pg_temp.check((select response ->> 'answer' from public.semantic_lookup(:'org', :'proj', 'gpt-5-mini', repeat('9', 32), pg_temp.vec(1), 0.95)) = 'OTHER SYSTEM PROMPT', 'system prompts are separate');
select pg_temp.denied(format($f$select public.semantic_store(%L, %L, 'gpt-5-mini', '', %L, %L, '{}', '', 0, 0, 0, 3600)$f$, :'org', :'other_proj', repeat('b', 32), pg_temp.vec(1)), 'cannot store into another org''s project', '22023');

-- refresh, expiry, validation
select pg_temp.check(public.semantic_store(:'org', :'proj', 'gpt-5-mini', '', repeat('a', 32), pg_temp.vec(1), '{"answer":"v2"}', 'openai', 12, 8, 0.0002, 3600) = :'e1'::bigint, 'the same prompt refreshes its entry');
update public.semantic_cache set expires_at = now() - interval '1 second' where id = :'e1';
select pg_temp.check((select count(*) from public.semantic_lookup(:'org', :'proj', 'gpt-5-mini', '', pg_temp.vec(1), 0.95)) = 0, 'expired entries never hit');
select public.semantic_store(:'org', :'proj', 'gpt-5-mini', '', repeat('c', 32), pg_temp.vec(3), '{"answer":"new"}', 'openai', 1, 1, 0, 3600);
select pg_temp.check(not exists (select 1 from public.semantic_cache where id = :'e1'), 'storing removes the namespace''s expired entries');
select pg_temp.denied(format($f$select * from public.semantic_lookup(%L, %L, 'gpt-5-mini', '', %L, 0.2)$f$, :'org', :'proj', pg_temp.vec(1)), 'a threshold below 0.5 is refused', '22023');
select pg_temp.denied(format($f$select public.semantic_store(%L, %L, 'gpt-5-mini', '', %L, %L, '{}', '', 0, 0, 0, 10)$f$, :'org', :'proj', repeat('d', 32), pg_temp.vec(1)), 'a ttl under a minute is refused', '22023');
select pg_temp.denied(format($f$select public.semantic_store(%L, %L, 'gpt-5-mini', '', %L, '[1,2,3]', '{}', '', 0, 0, 0, 3600)$f$, :'org', :'proj', repeat('e', 32)), 'vectors must have 512 dimensions', '22000');

-- the cap: the namespace keeps the newest entries only
reset role;
create or replace function private.semantic_cache_cap() returns int language sql immutable set search_path = '' as $$ select 3 $$; -- rolled back
set local role service_role;
select public.semantic_store(:'org', :'proj2', 'cap-model', '', md5(i::text), pg_temp.vec(i), '{}', '', 0, 0, 0, 3600) from generate_series(10, 14) i;
select pg_temp.check((select count(*) from public.semantic_cache where project_id = :'proj2' and model = 'cap-model') = 3, 'a namespace is trimmed to the cap');
select pg_temp.check((select count(*) from public.semantic_lookup(:'org', :'proj2', 'cap-model', '', pg_temp.vec(14), 0.99)) = 1
                 and (select count(*) from public.semantic_lookup(:'org', :'proj2', 'cap-model', '', pg_temp.vec(10), 0.99)) = 0, 'the oldest entries were evicted, the newest kept');
reset role;

-- members: no direct access, counts only
select pg_temp.as_user('00000000-0000-0000-0000-0000003400a1');
select pg_temp.denied('select count(*) from public.semantic_cache', 'members cannot read cached answers');
select pg_temp.denied(format($f$select * from public.semantic_lookup(%L, %L, 'gpt-5-mini', '', %L, 0.95)$f$, :'org', :'proj', pg_temp.vec(1)), 'members cannot call lookup');
select pg_temp.check((select sum(entries) from public.semantic_cache_stats(:'org')) >= 5 and (select sum(hits) from public.semantic_cache_stats(:'org')) >= 1, 'members see entry and hit counts for their org');
select pg_temp.check((select count(*) from public.semantic_cache_stats(:'other')) = 0, 'and nothing for another org');
reset role;

set local role service_role;
update public.semantic_cache set expires_at = now() - interval '1 second' where project_id = :'proj2';
select pg_temp.check(public.semantic_cache_purge_expired() >= 4, 'the daily purge deletes expired entries');
reset role;

select pg_temp.check((select active and schedule = '17 3 * * *' and command like '%semantic_cache_purge_expired%' from cron.job where jobname = 'semantic-cache-purge'), 'the daily purge is scheduled (pg_cron, 3.4c)');
do $$ begin raise notice 'SEMANTIC CACHE 3.4 TESTS PASSED'; end $$;
rollback;
