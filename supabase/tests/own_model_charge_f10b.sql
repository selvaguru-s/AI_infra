-- Module F10b test: accepting a quote charges the training price; a request that ends before it is live is refunded once. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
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
create function pg_temp.bal(o uuid) returns bigint language sql as $$ select coalesce((select balance_micro from public.org_balances where org_id = o), 0) $$;

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000005200a1', 'ch-owner@t.test'), ('00000000-0000-0000-0000-0000005200b1', 'ch-other@t.test'), ('00000000-0000-0000-0000-0000005200c1', 'ch-operator@t.test');
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000005200c1');
select org_id as org from public.org_members where user_id = '00000000-0000-0000-0000-0000005200a1' \gset
select org_id as other from public.org_members where user_id = '00000000-0000-0000-0000-0000005200b1' \gset
insert into public.projects (org_id, name) values (:'org', 'ch-proj') returning id as proj \gset
insert into public.providers (id, display_name, badge, kind, adapter) values ('selfhost-ch', 'Ch server', 'CH', 'built-in', 'selfhost');
insert into public.tunable_base_models (hf_repo, display_name, min_examples, max_examples, license, license_url, license_checked_at, enabled)
  values ('ch-test/Ok-1B', 'Ch Ok 1B', 1, 100, 'MIT', 'https://example.com/l', current_date, true) returning id as b_ok \gset
select public_name as src from public.models where owner_org_id is null and enabled order by public_name limit 1 \gset
insert into public.datasets (org_id, project_id, name, purpose) values (:'org', :'proj', 'ch-set', 'training') returning id as ds \gset
insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, held_out) values (:'org', :'ds', '[{"role":"user","content":"q"}]', 'a', false);
-- start from a known balance: exactly $100.00
select private.billing_apply(:'org', 'adjustment', 100000000 - pg_temp.bal(:'org'), 'ch-reset', 'test', '{}', null);
select pg_temp.check(pg_temp.bal(:'org') = 100000000, 'the org starts with $100.00');

-- a request helper: submit as the owner, quote as the operator
create function pg_temp.mk(p_name text, p_price numeric) returns uuid language plpgsql as $$
declare v_id uuid; v_proj uuid; v_ds uuid; v_b uuid; v_src text; v_org uuid;
begin
  select id into v_proj from public.projects where name = 'ch-proj'; select id into v_ds from public.datasets where name = 'ch-set';
  select id into v_b from public.tunable_base_models where hf_repo = 'ch-test/Ok-1B';
  select public_name into v_src from public.models where owner_org_id is null and enabled order by public_name limit 1;
  perform pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
  v_id := public.request_own_model(v_proj, p_name, v_ds, v_b, v_src, 'cheaper');
  reset role;
  perform pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
  perform public.platform_own_model_quote(v_id, p_price, 0.4, 1.2);
  return v_id;
end $$;

-- ---- accepting charges once
select pg_temp.mk('ch-one', 30) as r1 \gset
reset role;
select pg_temp.check((select charged_micro is null and refunded_micro is null from public.own_model_requests where id = :'r1') and pg_temp.bal(:'org') = 100000000, 'a quote that is not accepted charges nothing');
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.check((select status = 'accepted' and charged_micro = 30000000 and refunded_micro is null from public.own_model_accept_quote(:'r1')), 'accepting charges the training price');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 70000000, 'the balance went down by $30.00');
select pg_temp.check((select count(*) = 1 and bool_and(kind = 'training' and amount_micro = -30000000 and balance_after_micro = 70000000 and idem = 'train:' || :'r1' and (meta ->> 'request_id') = :'r1' and created_by = '00000000-0000-0000-0000-0000005200a1')
                        from public.credit_ledger where org_id = :'org' and kind = 'training'), 'one ledger line: kind training, who, which request');
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.denied(format($f$select public.own_model_accept_quote(%L)$f$, :'r1'), 'a second accept is refused', 'P0001');
reset role;
select pg_temp.check((select count(*) = 1 from public.credit_ledger where org_id = :'org' and kind = 'training') and pg_temp.bal(:'org') = 70000000, 'a second accept charged nothing more');
select pg_temp.check((select count(*) = 1 from public.credit_ledger where org_id = :'org' and kind = 'training') , 'still one debit');

-- ---- the customer cancels after accepting (before training): full refund, once
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.check((select status = 'cancelled' and charged_micro = 30000000 and refunded_micro = 30000000 from public.own_model_cancel(:'r1', 'changed my mind')), 'cancelling after accepting refunds the price');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 100000000, 'the balance is back to $100.00');
select pg_temp.check((select count(*) = 1 and bool_and(amount_micro = 30000000 and idem = 'train_refund:' || :'r1') from public.credit_ledger where org_id = :'org' and kind = 'training_refund'), 'one refund line');
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.denied(format($f$select public.own_model_cancel(%L)$f$, :'r1'), 'a cancelled request cannot be cancelled again', 'P0001');
reset role;
select pg_temp.check((select count(*) = 1 from public.credit_ledger where org_id = :'org' and kind = 'training_refund'), 'no second refund');

-- ---- not enough credit: refused with the numbers, nothing changes
select pg_temp.mk('ch-big', 250.5) as r2 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.denied(format($f$select public.own_model_accept_quote(%L)$f$, :'r2'), 'a price above the balance cannot be accepted', 'P0001');
do $$ begin
  begin perform public.own_model_accept_quote((select id from public.own_model_requests where name = 'ch-big'));
  exception when others then
    if sqlerrm not like '%$250.50%' or sqlerrm not like '%$100.00%' or sqlerrm not like '%Top up%' then raise exception 'FAIL: the message should give the price, the balance and what to do: %', sqlerrm; end if;
    raise notice 'ok: the refusal says $250.50, $100.00 and to top up';
  end;
end $$;
reset role;
select pg_temp.check((select status = 'quoted' and charged_micro is null from public.own_model_requests where id = :'r2') and pg_temp.bal(:'org') = 100000000
                     and (select count(*) = 1 from public.credit_ledger where org_id = :'org' and kind = 'training'), 'the refused accept changed nothing (status, balance, ledger)');
-- exactly the balance is enough (the balance may reach 0)
select pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
select public.platform_own_model_quote(:'r2', 100, 0.4, 1.2, 'now exactly the balance');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.check((select status = 'accepted' and charged_micro = 100000000 from public.own_model_accept_quote(:'r2')), 'a price equal to the balance can be accepted');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 0, 'the balance is $0.00');

-- ---- the operator declines / fails after the charge: refund once; then re-check the balance
select pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
select pg_temp.check((select status = 'rejected' and refunded_micro = 100000000 from public.platform_own_model_move(:'r2', 'rejected', 'cannot take this one')), 'the operator declining an accepted request refunds it');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 100000000, 'the balance is back to $100.00 after the decline');

select pg_temp.mk('ch-two', 40) as r3 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select public.own_model_accept_quote(:'r3');
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
select public.platform_own_model_move(:'r3', 'training');
select pg_temp.check(pg_temp.bal(:'org') = 60000000, 'training does not charge again');
select pg_temp.check((select status = 'failed' and refunded_micro = 40000000 from public.platform_own_model_move(:'r3', 'failed', 'out of memory')), 'a failed training refunds the price');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 100000000 and (select count(*) = 3 from public.credit_ledger where org_id = :'org' and kind = 'training_refund'), 'three refunds in all (cancel, decline, failure), the balance is back');

-- ---- a delivered model that then fails is refunded too; a live one is not
select pg_temp.mk('ch-three', 10) as r4 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select public.own_model_accept_quote(:'r4');
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
select public.platform_own_model_move(:'r4', 'training'); select public.platform_deliver_own_model(:'r4', 'selfhost-ch', 'ch-three-v1');
select pg_temp.check((select refunded_micro = 10000000 from public.platform_own_model_move(:'r4', 'failed', 'did not pass the checks')), 'a delivered model that fails its checks is refunded');
reset role;
select pg_temp.mk('ch-four', 10) as r5 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select public.own_model_accept_quote(:'r5');
reset role;
select pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
select public.platform_own_model_move(:'r5', 'training'); select public.platform_deliver_own_model(:'r5', 'selfhost-ch', 'ch-four-v1'); select public.platform_override_own_model_gate(:'r5', 'released by hand in the charge test'); select public.platform_own_model_move(:'r5', 'live');
select pg_temp.check((select status = 'retired' and refunded_micro is null from public.platform_own_model_move(:'r5', 'retired')), 'a live model that is retired keeps its charge (no refund)');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 90000000, 'the balance is $90.00: only the live model stays paid');

-- ---- a request that was never accepted has nothing to refund; a free quote posts nothing
select pg_temp.mk('ch-five', 5) as r6 \gset
select public.platform_own_model_move(:'r6', 'rejected', 'no thanks');
select pg_temp.check((select refunded_micro is null and charged_micro is null from public.own_model_requests where id = :'r6') and pg_temp.bal(:'org') = 90000000, 'declining a quote that was never accepted refunds nothing');
reset role;
select pg_temp.mk('ch-free', 0) as r7 \gset
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000005200a1');
select pg_temp.check((select status = 'accepted' and charged_micro = 0 from public.own_model_accept_quote(:'r7')), 'a free quote can be accepted');
select pg_temp.check((select status = 'cancelled' and refunded_micro is null from public.own_model_cancel(:'r7')), 'cancelling a free request refunds nothing');
reset role;
select pg_temp.check(pg_temp.bal(:'org') = 90000000 and (select count(*) = 0 from public.credit_ledger where org_id = :'org' and idem like '%' || :'r7'), 'a free quote posts no ledger line');

-- ---- a re-quote after an accepted charge is impossible, so the charge always matches the price paid
select pg_temp.as_admin('00000000-0000-0000-0000-0000005200c1');
select pg_temp.denied(format($f$select public.platform_own_model_quote(%L, 1, 1, 1)$f$, :'r4'), 'a failed request cannot be re-quoted', 'P0001');
reset role;

-- ---- ledger bookkeeping: the balance always equals the last line, and nobody else sees this org's ledger
select pg_temp.check((select balance_after_micro from public.credit_ledger where org_id = :'org' order by id desc limit 1) = pg_temp.bal(:'org'), 'the last ledger line matches the balance');
select pg_temp.as_user('00000000-0000-0000-0000-0000005200b1');
select pg_temp.check((select count(*) = 0 from public.credit_ledger where org_id = :'org' and kind in ('training', 'training_refund')), 'another org cannot see the training lines');
select pg_temp.denied(format($f$insert into public.credit_ledger (org_id, kind, amount_micro, balance_after_micro, idem) values (%L, 'training', -1, 0, 'x')$f$, :'org'), 'nobody writes the ledger directly');
reset role;
select pg_temp.denied(format($f$update public.credit_ledger set amount_micro = 0 where org_id = %L and kind = 'training'$f$, :'org'), 'the ledger stays append-only', 'P0001');
do $$ begin raise notice 'F10B CHARGE TESTS PASSED'; end $$;
rollback;
