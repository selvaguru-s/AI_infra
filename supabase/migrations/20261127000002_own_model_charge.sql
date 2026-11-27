-- Module F10b (Phase 5): the quote is paid for. Accepting a quote charges the training price from the org's credit; a request that ends before the model
-- is live (declined, failed, cancelled) is refunded in full.
--   * credit_ledger gets two kinds: 'training' (the debit) and 'training_refund'. Both go through private.billing_apply (idempotent: the same
--     idem never posts twice): 'train:<request id>' and 'train_refund:<request id>'.
--   * The charge and the refund happen INSIDE private.own_model_move, in the same transaction as the status change: if the charge fails (not enough
--     credit) the status does not change; a refund can only follow a charge, and only once.
--   * own_model_requests remembers what was charged and refunded (the ledger stays the source of truth).
--   * Every org needs the credit to accept, including grandfathered (non-enforced) orgs: training is real money.

alter table public.credit_ledger drop constraint credit_ledger_kind_check;
alter table public.credit_ledger add constraint credit_ledger_kind_check check (kind in ('free_credit', 'topup', 'usage', 'refund', 'adjustment', 'training', 'training_refund'));

alter table public.own_model_requests
  add column charged_micro bigint check (charged_micro >= 0),        -- set when the quote is accepted (0 for a free quote)
  add column refunded_micro bigint check (refunded_micro >= 0),
  add constraint own_model_requests_refund_after_charge check (refunded_micro is null or (charged_micro is not null and refunded_micro = charged_micro));

create or replace function private.own_model_move(p_request uuid, p_to text, p_kind text, p_note text) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_ok boolean; v_from text; v_micro bigint; v_bal bigint; v_charged bigint; v_refunded bigint;
begin
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  v_from := r.status;
  if p_kind = 'customer' and p_to not in ('accepted', 'cancelled') then raise exception 'customers can only accept a quote or cancel' using errcode = '42501'; end if;
  if p_kind = 'operator' and p_to in ('accepted', 'cancelled') then raise exception 'only the customer can accept a quote or cancel' using errcode = '42501'; end if;
  v_ok := case r.status
    when 'requested' then p_to in ('quoted', 'rejected', 'cancelled')
    when 'quoted' then p_to in ('quoted', 'accepted', 'rejected', 'cancelled')
    when 'accepted' then p_to in ('training', 'rejected', 'cancelled')
    when 'training' then p_to in ('delivered', 'failed')
    when 'delivered' then p_to in ('live', 'failed')
    when 'live' then p_to = 'retired'
    else false end;
  if not v_ok then raise exception 'a request that is % cannot become %', r.status, p_to using errcode = 'P0001'; end if;
  v_charged := r.charged_micro; v_refunded := r.refunded_micro;
  if p_to = 'accepted' then
    v_micro := round(r.train_price_usd * 1000000)::bigint;
    if v_micro > 0 then
      insert into public.org_balances (org_id) values (r.org_id) on conflict do nothing;
      select b.balance_micro into v_bal from public.org_balances b where b.org_id = r.org_id for update;      -- the same lock billing_apply takes: no usage charge slips in between
      if v_bal < v_micro then
        raise exception 'you need $% of credit to accept this price and your balance is $%. Top up on the Billing page, then accept again', to_char(v_micro / 1000000.0, 'FM999999990.00'), to_char(v_bal / 1000000.0, 'FM999999990.00') using errcode = 'P0001';
      end if;
      perform private.billing_apply(r.org_id, 'training', -v_micro, 'train:' || r.id::text, left('own model ' || r.name, 200), jsonb_build_object('request_id', r.id, 'name', r.name), (select auth.uid()));
    end if;
    v_charged := v_micro;
  elsif p_to in ('rejected', 'failed', 'cancelled') and coalesce(r.charged_micro, 0) > 0 and r.refunded_micro is null then
    perform private.billing_apply(r.org_id, 'training_refund', r.charged_micro, 'train_refund:' || r.id::text, left('refund own model ' || r.name, 200), jsonb_build_object('request_id', r.id, 'name', r.name, 'reason', p_to), (select auth.uid()));
    v_refunded := r.charged_micro;
  end if;
  update public.own_model_requests set status = p_to, updated_at = now(), accepted_at = case when p_to = 'accepted' then now() else accepted_at end,
    charged_micro = v_charged, refunded_micro = v_refunded where id = r.id returning * into r;
  insert into public.own_model_events (request_id, org_id, from_status, to_status, actor, actor_kind, note)
  values (r.id, r.org_id, v_from, p_to, (select auth.uid()), p_kind, nullif(btrim(p_note), ''));
  return r;
end $$;
revoke all on function private.own_model_move(uuid, text, text, text) from public, anon, authenticated;

-- the operator's request page also gets the base model's suggested prices (to prefill the quote form)
-- one request with its history, the dataset's health report, a small preview and the export log
create or replace function private.platform_get_own_model(p_request uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_report jsonb; v_train jsonb; v_held jsonb;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.dataset_id is not null then
    select d.report into v_report from public.datasets d where d.id = r.dataset_id;
    select coalesce(jsonb_agg(jsonb_build_object('messages', i.input_messages, 'answer', coalesce(nullif(i.expected_answer, ''), i.original_answer))), '[]') into v_train
      from (select * from public.dataset_items where dataset_id = r.dataset_id and included and not held_out and nullif(btrim(coalesce(nullif(expected_answer, ''), original_answer)), '') is not null order by created_at, id limit 5) i;
    select coalesce(jsonb_agg(jsonb_build_object('messages', i.input_messages, 'answer', coalesce(nullif(i.expected_answer, ''), i.original_answer))), '[]') into v_held
      from (select * from public.dataset_items where dataset_id = r.dataset_id and included and held_out and nullif(btrim(coalesce(nullif(expected_answer, ''), original_answer)), '') is not null order by created_at, id limit 2) i;
  end if;
  return jsonb_build_object(
    'request', to_jsonb(r) || jsonb_build_object('org_name', (select name from public.orgs where id = r.org_id), 'project_name', (select name from public.projects where id = r.project_id),
                                                 'customer_email', (select email from auth.users where id = r.created_by)),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'from_status', e.from_status, 'to_status', e.to_status, 'actor_kind', e.actor_kind, 'note', e.note, 'created_at', e.created_at) order by e.id), '[]')
                 from public.own_model_events e where e.request_id = r.id),
    'suggested', (select jsonb_build_object('train_price_usd_per_1k', b.train_price_usd_per_1k, 'input_price_per_1m', b.input_price_per_1m, 'output_price_per_1m', b.output_price_per_1m) from public.tunable_base_models b where b.id = r.base_model_id),
    'dataset_available', r.dataset_id is not null,
    'report', v_report,
    'preview', jsonb_build_object('train', coalesce(v_train, '[]'), 'held_out', coalesce(v_held, '[]')),
    'can_export', r.dataset_id is not null and r.status in ('quoted', 'accepted', 'training'),
    'exports', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.created_at, 'actor_email', u.email, 'part', x.part, 'row_count', x.row_count) order by x.id desc), '[]')
                  from (select * from public.own_model_exports where request_id = r.id order by id desc limit 30) x left join auth.users u on u.id = x.actor));
end $$;
