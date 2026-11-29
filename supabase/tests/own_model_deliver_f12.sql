-- Module F12 test: delivering an own model creates its private model and route (switched off), going live switches it on, anything else off again.
-- One transaction, rolled back.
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005400a1', 'dl-owner@t.test'), ('00000000-0000-0000-0000-0000005400b1', 'dl-other@t.test'), ('00000000-0000-0000-0000-0000005400c1', 'dl-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005400c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005400a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000005400b1' \gset
insert into public.projects (org_id, name) values (:'org', 'dl-proj') returning id as proj \gset
insert into public.providers (id, display_name, badge, kind, adapter, enabled) values ('selfhost-dl', 'DL server', 'DL', 'built-in', 'selfhost', true), ('selfhost-dloff', 'DL off', 'DO', 'built-in', 'selfhost', false);
insert into public.tunable_base_models (hf_repo, display_name, family, context_length, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('dl-test/Ok-1B', 'DL Ok 1B', 'dlfam', 4096, 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled order by public_name limit 1 \gset
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'dl-set', 'training') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, held_out) values (:'org', :'ds', '[{"role":"user","content":"q"}]', 'a', false);
select private.billing_apply(:'org', 'adjustment', 1000000000, 'dl-credit', 'test', '{}', null);

create function pg_temp.mk(p_name text, p_to text) returns uuid language plpgsql as $$
declare v_id uuid; v_proj uuid; v_ds uuid; v_b uuid; v_src text;
begin
  select id into v_proj from public.projects where name = 'dl-proj'; select id into v_ds from public.datasets where name = 'dl-set';
  select id into v_b from public.tunable_base_models where hf_repo = 'dl-test/Ok-1B';
  select public_name into v_src from public.models where owner_org_id is null and enabled order by public_name limit 1;
  perform pg_temp.as_user('00000000-0000-0000-0000-0000005400a1');
  v_id := public.request_own_model(v_proj, p_name, v_ds, v_b, v_src, 'cheaper');
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000005400c1', 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000005400c1', true);
  perform public.platform_own_model_quote(v_id, 20, 0.4, 1.2);
  reset role; perform pg_temp.as_user('00000000-0000-0000-0000-0000005400a1');
  perform public.own_model_accept_quote(v_id);
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000005400c1', 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000005400c1', true);
  perform public.platform_own_model_move(v_id, 'training');
  return v_id;
end $$;

select pg_temp.mk('dl-one', 'training') as r1 \gset
reset role;
-- ---- who may deliver, and what is checked
select pg_temp.as_user('00000000-0000-0000-0000-0000005400a1');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', 'dl-one-v1')$f$, :'r1'), 'a customer cannot deliver');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'azure-openai', 'dl-one-v1')$f$, :'r1'), 'only a self-hosted server can be chosen', '22023');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dloff', 'dl-one-v1')$f$, :'r1'), 'a server that is switched off cannot be chosen', '22023');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'nope', 'dl-one-v1')$f$, :'r1'), 'an unknown server is refused', '22023');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', 'has space')$f$, :'r1'), 'the server-side name is checked', '22023');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', '')$f$, :'r1'), 'the server-side name is needed', '22023');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', 'x')$f$, gen_random_uuid()), 'an unknown request is refused', 'P0002');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'delivered')$f$, :'r1'), 'the generic move cannot deliver', '22023');
select pg_temp.denied(format($f$select public.platform_own_model_move(%L, 'live')$f$, :'r1'), 'training cannot go live', 'P0001');
reset role;
select pg_temp.check((select count(*) = 0 from public.models where public_name = 'dl-one-v1'), 'refusals create no model');
select pg_temp.check((select status = 'training' from public.own_model_requests where id = :'r1'), 'and leave the request as it was');
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');

-- ---- delivering
select pg_temp.check((select status = 'delivered' and model_id is not null and adapter_name = 'dl-one-v1-lora' from public.platform_deliver_own_model(:'r1', 'selfhost-dl', 'dl-one-v1-lora', 'trained on 1 GPU')), 'the operator delivers a request in training');
reset role;
select model_id as mid from public.own_model_requests where id = :'r1' \gset
select pg_temp.check((select public_name = 'dl-one-v1' and owner_org_id = :'org' and kind = 'chat' and family = 'dlfam' and context_length = 4096 and fallback_model = :'src'
                             and capabilities ->> 'chat' = 'true' and enabled and not released from public.models where id = :'mid'),
                     'the private model <name>-v1 belongs to the customer, is a chat model of the base family, falls back to the model it replaces and starts ENABLED BUT UNRELEASED');
select pg_temp.check((select count(*) = 1 and bool_and(provider = 'selfhost-dl' and provider_model_id = 'dl-one-v1-lora' and priority = 1 and input_price = 0.4 and output_price = 1.2 and enabled and verified_at is not null and deployed_at is not null)
                        from public.model_routes where model_id = :'mid'), 'its one route is on the chosen server at the quoted prices, verified and deployed');
select pg_temp.check((select to_status = 'delivered' and note = 'trained on 1 GPU' and actor_kind = 'operator' from public.own_model_events where request_id = :'r1' order by id desc limit 1), 'the history has the delivery and its note');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', 'again')$f$, :'r1'), 'a request cannot be delivered twice', 'P0001');
-- not served yet: the customer does not see a switched-off model; the owner sees it once it is live
select pg_temp.as_user('00000000-0000-0000-0000-0000005400a1');
select pg_temp.check((select count(*) = 0 from public.models where id = :'mid'), 'a delivered model is not visible to the customer until it is live');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select public.platform_override_own_model_gate(:'r1', 'released by hand in the deliver test');
select pg_temp.check((select status = 'live' from public.platform_own_model_move(:'r1', 'live')), 'going live');
reset role;
select pg_temp.check((select enabled and released from public.models where id = :'mid'), 'going live releases the model');
select pg_temp.as_user('00000000-0000-0000-0000-0000005400a1');
select pg_temp.check((select count(*) = 1 and bool_and(owner_org_id = :'org') from public.models where id = :'mid'), 'the owner org sees its live model');
reset role;
select pg_temp.check((select count(*) = 1 and bool_and(input_price = 0.4 and output_price = 1.2 and provider = 'selfhost-dl' and owned_by_org) from public.model_catalog(:'org') where public_name = 'dl-one-v1'),
  'the Models page shows the quoted prices as they are: the org markup is not added to an own model');
select pg_temp.check((select count(*) = 0 from public.model_catalog(:'other') where public_name = 'dl-one-v1'), 'another org does not see the model in the catalog');
select pg_temp.as_user('00000000-0000-0000-0000-0000005400b1');
select pg_temp.check((select count(*) = 0 from public.models where id = :'mid'), 'another org does not see the model');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select pg_temp.check((select status = 'retired' from public.platform_own_model_move(:'r1', 'retired')), 'retiring');
reset role;
select pg_temp.check((select not enabled from public.models where id = :'mid'), 'a retired model is switched off');

-- ---- a delivered model that fails its checks is switched off and refunded; a public name is protected; a name clash is refused cleanly
select pg_temp.mk('dl-two', 'training') as r2 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select public.platform_deliver_own_model(:'r2', 'selfhost-dl', 'dl-two-v1');
select pg_temp.check((select status = 'failed' and refunded_micro = 20000000 from public.platform_own_model_move(:'r2', 'failed', 'did not pass')), 'a delivered model that fails is refunded');
reset role;
select pg_temp.check((select not enabled and not released from public.models where public_name = 'dl-two-v1' and owner_org_id = :'org'), 'and is switched off');
insert into public.models (public_name, display_name, context_length) values ('dl-three-v1', 'a public model', 8192);
select pg_temp.mk('dl-three', 'training') as r3 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', 'x')$f$, :'r3'), 'a name that a public model has is refused', '22023');
reset role;
insert into public.models (public_name, display_name, context_length, owner_org_id) values ('dl-four-v1', 'already theirs', 8192, :'org');
select pg_temp.mk('dl-four', 'training') as r4 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select pg_temp.denied(format($f$select public.platform_deliver_own_model(%L, 'selfhost-dl', 'x')$f$, :'r4'), 'a name the customer already uses is refused in plain words', '22023');
reset role;
select pg_temp.check((select status = 'training' and model_id is null from public.own_model_requests where id = :'r4') and (select count(*) = 1 from public.models where public_name = 'dl-four-v1'), 'a refused delivery rolls everything back');

-- ---- the fallback must be a model of an owner, and the operator page lists the servers
select pg_temp.denied($q$update public.models set fallback_model = 'x' where owner_org_id is null and enabled and id = (select id from public.models where owner_org_id is null limit 1)$q$, 'a public model cannot have a fallback model', '23514');
select pg_temp.as_user('00000000-0000-0000-0000-0000005400c1');
select pg_temp.check((select (select count(*) from jsonb_array_elements(g -> 'selfhost_providers') p where p ->> 'id' in ('selfhost-dl', 'selfhost-dloff')) = 2 and (g -> 'request' ->> 'adapter_name') is null
                        from (select public.platform_get_own_model(:'r4') g) x), 'the operator page lists the self-hosted servers');
reset role;
do $$ begin raise notice 'F12 DELIVER TESTS PASSED'; end $$;
rollback;
