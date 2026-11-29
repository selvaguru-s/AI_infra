-- Module 2.8 test: credits ledger, payments, pricing visibility, platform admin functions. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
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

insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-0000000000f1','owner@t.test'),('00000000-0000-0000-0000-0000000000f2','dev@t.test'),('00000000-0000-0000-0000-0000000000f3','bill@t.test'),
 ('00000000-0000-0000-0000-0000000000f4','ana@t.test'),('00000000-0000-0000-0000-0000000000f5','adm@t.test'),('00000000-0000-0000-0000-0000000000f9','other@t.test');
select org_id as org from public.org_members where user_id='00000000-0000-0000-0000-0000000000f1' \gset
select org_id as other_org from public.org_members where user_id='00000000-0000-0000-0000-0000000000f9' \gset
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000f2','00000000-0000-0000-0000-0000000000f3','00000000-0000-0000-0000-0000000000f4','00000000-0000-0000-0000-0000000000f5'));
insert into public.org_members values (:'org','00000000-0000-0000-0000-0000000000f2','developer'),(:'org','00000000-0000-0000-0000-0000000000f3','billing'),
  (:'org','00000000-0000-0000-0000-0000000000f4','analyst'),(:'org','00000000-0000-0000-0000-0000000000f5','admin');

-- ---- a NEW organization starts with billing on, a $5 welcome credit (once) and one ledger line
select pg_temp.check((select enforced from public.org_billing where org_id = :'org'), 'a new org has credit enforcement on');
select pg_temp.check((select balance_micro from public.org_balances where org_id = :'org') = 5000000, 'new org gets the $5 free credit');
select pg_temp.check((select count(*) from public.credit_ledger where org_id = :'org') = 1 and (select kind from public.credit_ledger where org_id = :'org') = 'free_credit', 'one ledger line for it');
select pg_temp.check((select free_credit_granted from public.org_billing where org_id = :'org'), 'and the free credit is marked as granted');

-- ---- the ledger moves only through billing_apply, and idempotently
select * from public.billing_apply(:'org', 'topup', 10000000, 'pay:p1', 'receipt 1');
select pg_temp.check((select balance_micro from public.org_balances where org_id = :'org') = 15000000, 'a top-up adds to the balance');
select applied from public.billing_apply(:'org', 'topup', 10000000, 'pay:p1', 'receipt 1') \gset
select pg_temp.check(:'applied' = 'f' and (select balance_micro from public.org_balances where org_id = :'org') = 15000000, 'the same idempotency key never posts twice');
select * from public.billing_apply(:'org', 'usage', -1234567, 'usage:w1', 'usage');
select pg_temp.check((select balance_micro from public.org_balances where org_id = :'org') = 13765433 and (select balance_after_micro from public.credit_ledger where org_id = :'org' and idem = 'usage:w1') = 13765433, 'usage debits and the ledger line records the balance after');
select pg_temp.check((select sum(amount_micro) from public.credit_ledger where org_id = :'org') = (select balance_micro from public.org_balances where org_id = :'org'), 'the ledger always sums to the balance');
select pg_temp.denied($$update public.credit_ledger set amount_micro = 0$$, 'the ledger cannot be updated, even by the table owner', 'P0001');
select pg_temp.denied(format('delete from public.credit_ledger where org_id = %L', :'org'), 'ledger lines cannot be deleted while the org exists', 'P0001');
select pg_temp.denied(format($f$select public.billing_apply(%L, 'bogus', 1, 'x')$f$, :'org'), 'unknown ledger kinds are refused', '23514');

-- ---- nobody but the service writes money tables
insert into public.payments (org_id, provider, provider_ref, amount_cents, status) values (:'org', 'dummy', 'ref-1', 2500, 'succeeded');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
select pg_temp.denied(format($f$insert into public.payments (org_id, provider, provider_ref, amount_cents) values (%L, 'dummy', 'x', 100)$f$, :'org'), 'owner cannot create payments directly');
select pg_temp.denied($$update public.org_balances set balance_micro = 999999999999$$, 'owner cannot edit the balance');
select pg_temp.denied($$update public.org_billing set markup_pct = 0, enforced = false$$, 'owner cannot change their own markup or switch enforcement off');
select pg_temp.denied($$delete from public.credit_ledger$$, 'owner cannot touch the ledger');
select pg_temp.denied($$select public.billing_apply(gen_random_uuid(), 'topup', 1000000, 'self')$$, 'owner cannot call the posting function');
select pg_temp.denied($$select public.billing_balances(array[gen_random_uuid()])$$, 'nor the bulk balance reader');
select pg_temp.denied($$select * from public.billing_settings$$, 'the settings table itself is not readable');
select pg_temp.check((select balance_micro from public.org_balances) = 13765433 and (select count(*) from public.payments) >= 1, 'the owner reads their balance and payments');
select pg_temp.reset();

-- ---- who can see the money
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
select pg_temp.check((select count(*) from public.credit_ledger) = 3 and (select count(*) from public.payments where org_id = :'org') >= 1 and (select count(*) from public.org_balances) = 1, 'the billing role sees ledger, payments and balance');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f5');
select pg_temp.check((select count(*) from public.credit_ledger) = 3, 'admin sees the ledger');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select pg_temp.check((select count(*) from public.credit_ledger) = 0 and (select count(*) from public.payments) = 0 and (select count(*) from public.org_balances) = 0 and (select count(*) from public.org_billing) = 0, 'developer sees no money tables');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f4');
select pg_temp.check((select count(*) from public.credit_ledger) = 0, 'analyst sees no ledger');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f9');
select pg_temp.check((select count(*) from public.credit_ledger where org_id = :'org') = 0 and (select count(*) from public.payments where org_id = :'org') = 0, 'another org sees nothing');
select pg_temp.reset();

-- ---- pricing is visible to every member of the org, not to outsiders
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select markup_pct as mk, byok_fee_pct as bf, min_topup_usd as mn, enforced as en from public.billing_pricing(:'org') \gset
select pg_temp.check(:'mk'::numeric = 5 and :'bf'::numeric = 0 and :'mn'::numeric = 10 and :'en' = 't', 'a developer can read the org''s pricing (5% markup, 0% BYOK fee, $10 minimum)');
select pg_temp.check(public.can_manage_billing(:'org') = false, 'but cannot manage billing');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
select pg_temp.check(public.can_manage_billing(:'org'), 'the billing role can');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f9');
select pg_temp.denied(format('select * from public.billing_pricing(%L)', :'org'), 'an outsider cannot read another org''s pricing');
select pg_temp.reset();

-- ---- platform admin (operator) functions
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
select pg_temp.check(public.is_platform_admin() = false, 'an org owner is not a platform admin');
select pg_temp.denied($$select public.platform_set_settings(0, 0, 100, 1, 1000, true)$$, 'owners cannot change platform prices (no setting their own markup)');
select pg_temp.denied(format('select public.platform_set_org(%L, 0, 0, false)', :'org'), 'nor a single org''s pricing');
select pg_temp.denied(format('select public.platform_grant(%L, 1000, ''free money'')', :'org'), 'nor grant themselves credit');
select pg_temp.denied($$select * from public.platform_list_orgs()$$, 'nor list every org');
select pg_temp.reset();
insert into public.platform_admins (user_id) values ('00000000-0000-0000-0000-0000000000f9');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f9');
select pg_temp.check(public.is_platform_admin(), 'the platform admin is recognised');
select public.platform_set_org(:'org', 12.5, 1, true);
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
select markup_pct as mk2, byok_fee_pct as bf2 from public.billing_pricing(:'org') \gset
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f9');
select pg_temp.check(:'mk2'::numeric = 12.5 and :'bf2'::numeric = 1, 'a per-org override replaces the default');
select public.platform_grant(:'org', 20, 'design partner credit');
select pg_temp.reset();
select pg_temp.check((select balance_micro from public.org_balances where org_id = :'org') = 33765433, 'the grant added $20 to the balance');
select pg_temp.check((select count(*) from public.audit_log where org_id = :'org' and action in ('billing.pricing_changed','billing.credit_adjusted')) = 2, 'platform changes are audited');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f9');
select pg_temp.denied(format('select public.platform_grant(%L, 0, ''x'')', :'org'), 'a zero grant is refused', '22023');
select pg_temp.denied(format('select public.platform_set_org(%L, 900, 0, true)', :'org'), 'markup above 500%% is refused', '23514');
select public.platform_set_settings(7, 0.5, 2.5, 20, 500, true);
select pg_temp.check((select count(*) from public.platform_list_orgs()) >= 2, 'the admin lists organizations with balances');
select pg_temp.reset();
-- new defaults apply to organizations created afterwards
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000fa','late@t.test');
select pg_temp.check((select balance_micro from public.org_balances b join public.org_members m on m.org_id = b.org_id where m.user_id = '00000000-0000-0000-0000-0000000000fa') = 2500000, 'after the admin changed the free credit to $2.50 a new org gets $2.50');

-- ---- deleting an organization removes its money rows with it
delete from public.orgs where id = :'org';
select pg_temp.check(not exists (select 1 from public.credit_ledger where org_id = :'org') and not exists (select 1 from public.payments where org_id = :'org'), 'deleting the org removes ledger and payments');
rollback;
\echo BILLING 2.8 TESTS PASSED
