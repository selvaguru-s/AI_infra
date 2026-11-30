-- Module F7 test: tunable_base_models (operator-only writes, customers read only enabled rows, the licence rule, validation, history). Rolled back.
\set ON_ERROR_STOP on
begin;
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

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000004700a1', 'bm-operator@t.test'), ('00000000-0000-0000-0000-0000004700b1', 'bm-customer@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000004700a1');

-- the four placeholders are there and switched off
-- the hosted database may hold models the operator has since set up, so the test counts relative to what is there
select count(*) as n0, count(*) filter (where enabled) as e0 from public.tunable_base_models \gset
select pg_temp.check((select count(*) >= 4 and bool_and(not enabled or license is not null) from public.tunable_base_models), 'the placeholder models are there, and none is switched on without a confirmed licence');

-- a customer: no table access, no operator functions, and sees only enabled rows (none yet)
select pg_temp.as_user('00000000-0000-0000-0000-0000004700b1');
select pg_temp.denied('select * from public.tunable_base_models', 'a customer cannot read the table directly');
select pg_temp.denied('select * from public.tunable_base_model_changes', 'a customer cannot read the history');
select pg_temp.denied($f$select public.platform_list_base_models()$f$, 'a customer cannot list for the operator', '42501');
select pg_temp.denied($f$select public.platform_save_base_model(null, '{"hf_repo":"a/b","display_name":"x"}')$f$, 'a customer cannot save', '42501');
select pg_temp.check((select count(*) = :e0 from public.tunable_base_models()), 'a customer sees only the enabled models');
reset role;

-- the operator
select pg_temp.as_admin('00000000-0000-0000-0000-0000004700a1');
select pg_temp.check((select jsonb_array_length(public.platform_list_base_models() -> 'models') = :n0), 'the operator lists every model');
set local role authenticated;
select pg_temp.check((select jsonb_array_length(public.platform_list_base_models() -> 'models') = :n0), 'the operator can call the functions as a signed-in user (grants are right)');
reset role;
select (public.platform_save_base_model(null, '{"hf_repo":"acme/Tiny-1B","display_name":"Tiny 1B","params_b":1.1,"context_length":4096,"good_for":["qa","support","qa"," "],"train_price_usd_per_1k":2.5,"input_price_per_1m":0.2,"output_price_per_1m":0.4,"notes":"mine"}') ->> 'id')::uuid as tiny \gset
select pg_temp.check((select not enabled and good_for = array['qa','support'] and train_price_usd_per_1k = 2.5 and notes = 'mine' from public.tunable_base_models where id = :'tiny'), 'a new model starts switched off; good_for is trimmed and de-duplicated');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"enabled":true}')$f$, :'tiny'), 'switching on needs a confirmed licence', '22023');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"enabled":true,"license":"Apache-2.0","license_url":"https://example.com/license"}')$f$, :'tiny'), 'a licence name and link without the check date is not enough', '22023');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"license_url":"http://example.com/x"}')$f$, :'tiny'), 'the licence link must be https', '23514');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"min_examples":500,"max_examples":100}')$f$, :'tiny'), 'most examples cannot be below fewest', '22023');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"params_b":"big"}')$f$, :'tiny'), 'sizes must be numbers', '22023');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"input_price_per_1m":-1}')$f$, :'tiny'), 'prices cannot be negative', '23514');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"license_checked_at":"yesterday"}')$f$, :'tiny'), 'the check date must look like a date', '22023');
select pg_temp.denied($f$select public.platform_save_base_model(null, '{"hf_repo":"acme/Tiny-1B","display_name":"again"}')$f$, 'the Hugging Face name is unique', '22023');
select pg_temp.denied($f$select public.platform_save_base_model(null, '{"hf_repo":"no spaces/allowed here","display_name":"x"}')$f$, 'the Hugging Face name is checked', '23514');
select pg_temp.denied($f$select public.platform_save_base_model(null, '{"display_name":"only a name"}')$f$, 'a new model needs both names', '22023');
select pg_temp.denied($f$select public.platform_save_base_model('00000000-0000-0000-0000-00000000dead', '{"notes":"x"}')$f$, 'an unknown model is not found', 'P0002');
select public.platform_save_base_model(:'tiny', '{"license":"Apache-2.0","license_url":"https://example.com/license","license_checked_at":"2026-11-26","enabled":true}');
select pg_temp.check((select enabled and license = 'Apache-2.0' and license_checked_at = date '2026-11-26' and updated_by = '00000000-0000-0000-0000-0000004700a1' from public.tunable_base_models where id = :'tiny'), 'with a confirmed licence it can be switched on (and who did it is recorded)');
reset role;

-- a customer now sees exactly the enabled model, without the operator's notes
select pg_temp.as_user('00000000-0000-0000-0000-0000004700b1');
select pg_temp.check((select count(*) = :e0 + 1 and bool_or(hf_repo = 'acme/Tiny-1B' and input_price_per_1m = 0.2 and license = 'Apache-2.0') from public.tunable_base_models()), 'a customer sees the enabled model and its prices');
select pg_temp.check((select to_jsonb(t) ? 'notes' = false and to_jsonb(t) ? 'license_checked_at' = false from public.tunable_base_models() t where t.hf_repo = 'acme/Tiny-1B'), 'the customer view carries no operator notes and no check date');
reset role;
do $$ begin
  begin set local role anon; perform * from public.tunable_base_models(); raise exception 'FAIL: anonymous could call it';
  exception when insufficient_privilege then raise notice 'ok: anonymous cannot call it'; end;
end $$;
reset role;

-- the licence can be withdrawn only by switching the model off first (the table rule is the backstop)
select pg_temp.as_admin('00000000-0000-0000-0000-0000004700a1');
select pg_temp.denied(format($f$select public.platform_save_base_model(%L, '{"license":null}')$f$, :'tiny'), 'an enabled model cannot lose its licence', '22023');
select public.platform_save_base_model(:'tiny', '{"enabled":false}');
select pg_temp.check((select count(*) = :e0 from public.tunable_base_models()), 'switched off, it disappears for customers');
select pg_temp.check((select (c ->> 'action') = 'disable' from jsonb_array_elements(public.platform_list_base_models() -> 'changes') c limit 1), 'the history shows the latest change first');
select pg_temp.check((select array_agg(c ->> 'action' order by (c ->> 'id')::bigint) filter (where c ->> 'label' = 'Tiny 1B') = array['insert', 'update', 'disable'] from jsonb_array_elements(public.platform_list_base_models() -> 'changes') c), 'the history has insert, update (licence + switch on together), disable for the model');
select pg_temp.check((select bool_or(c ->> 'actor_email' = 'bm-operator@t.test') from jsonb_array_elements(public.platform_list_base_models() -> 'changes') c), 'the history names the operator');
reset role;

do $$ begin raise notice 'F7 TUNABLE BASE MODELS TESTS PASSED'; end $$;
rollback;
