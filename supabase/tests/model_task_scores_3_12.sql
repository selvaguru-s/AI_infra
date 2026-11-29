-- Module 3.12a test: model_task_scores (blend, seed, read-only tenants, worker replace, platform-admin editor). One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000003c00a1', 'sc-owner@t.test'), ('00000000-0000-0000-0000-0000003c00b1', 'sc-other@t.test'),
  ('00000000-0000-0000-0000-0000003c00a9', 'sc-admin@t.test');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000003c00a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000003c00b1' \gset

-- the spec's blend Q = (n Qt + k Qg) / (n + k), k = 50
select pg_temp.check(public.blend_quality(50, 0.9, 0.7) = 0.8, 'blend: 50 samples = half tenant, half baseline');
select pg_temp.check(public.blend_quality(150, 0.9, 0.7) = 0.85, 'blend: 150 samples = three quarters tenant');
select pg_temp.check(public.blend_quality(0, 0.9, 0.7) = 0.7 and public.blend_quality(null, 0.9, 0.7) = 0.7 and public.blend_quality(10, null, 0.7) = 0.7, 'blend: no tenant data = the baseline');
select pg_temp.check(public.blend_quality(10, 0.9, null) = 0.9, 'blend: no baseline = the tenant''s own average');
select pg_temp.check(public.blend_quality(10, 0.9, 0.7, 10) = 0.8, 'blend: k can be changed');

-- the placeholder baseline
-- Z5a: switched-off models (removed providers) keep their baseline rows, so the check is: every ENABLED chat model has baseline rows
select pg_temp.check(not exists (select 1 from public.models m where m.owner_org_id is null and m.enabled and m.capabilities ->> 'chat' = 'true'
  and not exists (select 1 from public.model_task_scores s where s.org_id is null and s.model = m.public_name)), 'every enabled chat model has baseline rows');
select pg_temp.check((select count(*) = 0 from public.model_task_scores where org_id is null and verified), 'every baseline row starts as a placeholder (verified = false)');
select pg_temp.check((select bool_and(note is not null and quality between 0 and 1) from public.model_task_scores where org_id is null), 'placeholders say so and are valid');
select pg_temp.check((select count(*) = 0 from public.model_task_scores s join public.models m on m.public_name = s.model and m.owner_org_id is null where s.org_id is null and s.task = 'vision' and m.capabilities ->> 'vision' is distinct from 'true'), 'no vision score for a model without vision');
select pg_temp.check((select q.quality > w.quality from public.model_task_scores q, public.model_task_scores w where q.org_id is null and w.org_id is null and q.model = 'gpt-6-sol' and w.model = 'gpt-5-nano' and q.task = 'general' and w.task = 'general'), 'a top-tier model is baselined above a nano model');
select pg_temp.check((select (a.quality - b.quality) > (c.quality - d.quality) from public.model_task_scores a, public.model_task_scores b, public.model_task_scores c, public.model_task_scores d
   where a.org_id is null and b.org_id is null and c.org_id is null and d.org_id is null
     and a.model = 'gpt-6-sol' and b.model = 'gpt-5-nano' and a.task = 'reasoning' and b.task = 'reasoning' and c.model = 'gpt-6-sol' and d.model = 'gpt-5-nano' and c.task = 'qa' and d.task = 'qa'), 'a nano model loses more on reasoning than on question answering');

-- constraints
select pg_temp.denied($$insert into public.model_task_scores (org_id, model, task, quality) values (null, 'gpt-5-mini', 'qa', 0.5)$$, 'one baseline row per model and task', '23505');
select pg_temp.denied($$insert into public.model_task_scores (org_id, model, task, quality) values (null, 'some-model', 'nonsense', 0.5)$$, 'tasks are the known labels', '23514');
select pg_temp.denied($$insert into public.model_task_scores (org_id, model, task, quality) values (null, 'some-model', 'qa', 1.5)$$, 'quality is between 0 and 1', '23514');
select pg_temp.denied(format($f$insert into public.model_task_scores (org_id, model, task, quality) values (%L, 'some-model', 'qa', 0.5)$f$, :'org'), 'an org row needs the tenant''s own average', '23514');
select pg_temp.denied($$insert into public.model_task_scores (org_id, model, task, quality, tenant_quality) values (null, 'some-model', 'qa', 0.5, 0.5)$$, 'a baseline row has no tenant average', '23514');

-- the worker replaces an org's rows in one call
select public.scores_replace_org(:'org', '[{"model":"gpt-5-mini","task":"qa","quality":0.8,"tenant_quality":0.9,"samples":50,"sources":{"evals":30,"monitors":20}},
  {"model":"gpt-5-mini","task":"general","quality":0.78,"tenant_quality":0.85,"samples":60,"sources":{"evals":30,"monitors":20,"feedback":10}},
  {"model":"gpt-5","task":"qa","quality":0.9,"tenant_quality":0.9,"samples":3,"sources":{"feedback":3}}]'::jsonb) as n \gset
select pg_temp.check(:n = 3 and (select count(*) from public.model_task_scores where org_id = :'org') = 3, 'the worker writes the org''s rows');
select public.scores_replace_org(:'org', '[{"model":"gpt-5-mini","task":"qa","quality":0.82,"tenant_quality":0.91,"samples":60,"sources":{"evals":60}}]'::jsonb);
select pg_temp.check((select count(*) = 1 and bool_and(quality = 0.82 and samples = 60) from public.model_task_scores where org_id = :'org'), 'a later run updates what is there and removes what aged out');
select pg_temp.check((select count(*) = 0 from public.model_task_scores where org_id = :'other' and model <> 'fixture-model'), 'another org''s rows are untouched');
select pg_temp.denied(format($f$select public.scores_replace_org(%L, '{"not":"an array"}')$f$, :'org'), 'the rows must be a list', '22023');

-- tenants read their own rows and the baseline, nothing else, and cannot write
select pg_temp.as_user('00000000-0000-0000-0000-0000003c00a1');
select pg_temp.check((select count(*) from public.model_task_scores where org_id = :'org') = 1 and (select count(*) from public.model_task_scores where org_id is null) > 400, 'a tenant reads its own rows and the global baseline');
select pg_temp.check((select count(*) from public.model_task_scores where org_id = :'other') = 0, 'but not another org''s rows');
select pg_temp.denied($$update public.model_task_scores set quality = 1 where org_id is null$$, 'a tenant cannot edit the baseline');
select pg_temp.denied(format($f$update public.model_task_scores set quality = 1 where org_id = %L$f$, :'org'), 'or its own row');
select pg_temp.denied(format($f$insert into public.model_task_scores (org_id, model, task, quality, tenant_quality, samples) values (%L, 'x', 'qa', 1, 1, 1)$f$, :'org'), 'or add rows');
select pg_temp.denied(format($f$select public.scores_replace_org(%L, '[]')$f$, :'org'), 'or call the worker function');
-- model_scores_for: own value where there is one, the baseline elsewhere
select pg_temp.check((select source = 'tenant' and quality = 0.82 and tenant_quality = 0.91 and samples = 60 from public.model_scores_for(:'org') where model = 'gpt-5-mini' and task = 'qa'), 'model_scores_for: the org''s blend where it has one');
select pg_temp.check((select source = 'baseline' and samples = 0 and tenant_quality is null and not verified from public.model_scores_for(:'org') where model = 'gpt-5' and task = 'qa'), 'and the baseline (a placeholder) where it has none');
select pg_temp.check((select count(*) from public.model_scores_for(:'other') where source = 'tenant') = 0, 'another org''s view has none of that org''s rows');
select pg_temp.denied($$select * from public.platform_list_scores()$$, 'a normal user cannot list the editor', '42501');
select pg_temp.denied($$select public.platform_set_score('gpt-5-mini', 'qa', 0.5)$$, 'nor change the baseline', '42501');
reset role;

-- a platform admin edits the baseline; every org's blend moves with it
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000003c00a9');
select pg_temp.as_user('00000000-0000-0000-0000-0000003c00a9');
select pg_temp.check((select count(*) from public.platform_list_scores()) > 400 and (select count(*) = 0 from public.platform_list_scores() where verified), 'an admin lists the baseline (placeholders first)');
select public.platform_set_score('gpt-5-mini', 'qa', 0.70, true, ' measured on 2026-11-17 ');
select pg_temp.check((select quality = 0.70 and verified and note = 'measured on 2026-11-17' from public.platform_list_scores() where model = 'gpt-5-mini' and task = 'qa'), 'the baseline is updated, marked verified, with a trimmed note');
reset role;
select pg_temp.check((select quality = round(public.blend_quality(60, 0.91, 0.70), 4) from public.model_task_scores where org_id = :'org' and model = 'gpt-5-mini' and task = 'qa'), 'the org''s blend was recomputed against the new baseline');
select pg_temp.check((select updated_by = '00000000-0000-0000-0000-0000003c00a9' from public.model_task_scores where org_id is null and model = 'gpt-5-mini' and task = 'qa'), 'who changed it is recorded');
select pg_temp.as_user('00000000-0000-0000-0000-0000003c00a9');
select pg_temp.denied($$select public.platform_set_score('gpt-5-mini', 'qa', 1.2)$$, 'the admin cannot set an impossible quality', '22023');
select pg_temp.denied($$select public.platform_set_score('no-such-model', 'qa', 0.5)$$, 'nor a model that has no row', '22023');
select pg_temp.denied($$select public.platform_set_score('gpt-5-mini', 'nonsense', 0.5)$$, 'nor an unknown task', '22023');
reset role;
do $$ begin raise notice 'MODEL TASK SCORES 3.12 TESTS PASSED'; end $$;
rollback;
