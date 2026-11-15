-- Module 2.8: billing with prepaid CREDITS (plans can be added later without a rewrite). Money in the ledger is integer
-- micro-dollars (1 USD = 1,000,000); payments are integer cents. Users can READ their org's balance, ledger and payments but
-- never write: the gateway (service key) creates payments, applies webhooks and posts usage; platform admins (operators)
-- change prices and grant credit through checked functions.

create table public.billing_settings (
  id int primary key default 1 check (id = 1),                      -- a single row
  default_markup_pct numeric(6,2) not null default 5 check (default_markup_pct between 0 and 500),
  default_byok_fee_pct numeric(6,2) not null default 0 check (default_byok_fee_pct between 0 and 100),
  free_credit_usd numeric(10,2) not null default 5 check (free_credit_usd >= 0),
  min_topup_usd numeric(10,2) not null default 10 check (min_topup_usd > 0),
  max_topup_usd numeric(10,2) not null default 1000 check (max_topup_usd >= min_topup_usd),
  enforce_for_new_orgs boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
insert into public.billing_settings default values;

create table public.platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.org_billing (
  org_id uuid primary key references public.orgs(id) on delete cascade,
  markup_pct numeric(6,2) check (markup_pct between 0 and 500),          -- null = platform default
  byok_fee_pct numeric(6,2) check (byok_fee_pct between 0 and 100),      -- null = platform default
  enforced boolean not null default false,                               -- true: requests on our keys need credit
  free_credit_granted boolean not null default false,
  updated_at timestamptz not null default now()
);

create table public.org_balances (
  org_id uuid primary key references public.orgs(id) on delete cascade,
  balance_micro bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table public.credit_ledger (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  kind text not null check (kind in ('free_credit','topup','usage','refund','adjustment')),
  amount_micro bigint not null,                      -- + credit, - debit
  balance_after_micro bigint not null,
  idem text not null,                                -- idempotency key: the same event never posts twice
  ref text,                                          -- payment id, usage window, note...
  meta jsonb not null default '{}',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (org_id, idem)
);
create index credit_ledger_org_idx on public.credit_ledger (org_id, id desc);
create function private.ledger_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then raise exception 'the credit ledger is append-only'; end if;
  -- DELETE is allowed only as part of deleting the whole organization (the org row is already gone in a cascade)
  if exists (select 1 from public.orgs o where o.id = old.org_id) then raise exception 'the credit ledger is append-only'; end if;
  return old;
end $$;
create trigger credit_ledger_no_change before update or delete on public.credit_ledger
  for each row execute function private.ledger_immutable();

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  receipt_no bigint generated always as identity unique,
  org_id uuid not null references public.orgs(id) on delete cascade,
  provider text not null check (provider in ('dummy','stripe','razorpay')),
  provider_ref text not null,
  amount_cents int not null check (amount_cents > 0),
  currency text not null default 'usd',
  status text not null default 'pending' check (status in ('pending','succeeded','failed','refunded')),
  failure_reason text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (provider, provider_ref)
);
create index payments_org_idx on public.payments (org_id, created_at desc);

create table public.payment_events (            -- webhook idempotency: an event id is processed once
  provider text not null,
  event_id text not null,
  payment_id uuid references public.payments(id) on delete set null,
  type text not null,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);

-- ---------------------------------------------------------------- the ONLY way to move money (service role / definer code)
create function private.billing_apply(p_org uuid, p_kind text, p_amount bigint, p_idem text, p_ref text, p_meta jsonb, p_user uuid)
returns table (applied boolean, balance bigint)
language plpgsql security definer set search_path = ''
as $$
declare v bigint;
begin
  insert into public.org_balances (org_id) values (p_org) on conflict do nothing;
  select b.balance_micro into v from public.org_balances b where b.org_id = p_org for update;   -- serialises concurrent postings
  if exists (select 1 from public.credit_ledger l where l.org_id = p_org and l.idem = p_idem) then
    return query select false, v;
    return;
  end if;
  v := v + p_amount;
  update public.org_balances set balance_micro = v, updated_at = now() where org_id = p_org;
  insert into public.credit_ledger (org_id, kind, amount_micro, balance_after_micro, idem, ref, meta, created_by)
  values (p_org, p_kind, p_amount, v, p_idem, p_ref, coalesce(p_meta, '{}'), p_user);
  return query select true, v;
end $$;
revoke all on function private.billing_apply(uuid, text, bigint, text, text, jsonb, uuid) from public, anon, authenticated;

create function public.billing_apply(p_org uuid, p_kind text, p_amount bigint, p_idem text, p_ref text default null, p_meta jsonb default '{}')
returns table (applied boolean, balance bigint) language sql security invoker set search_path = ''
as $$ select * from private.billing_apply(p_org, p_kind, p_amount, p_idem, p_ref, p_meta, null) $$;
create function public.billing_balances(p_orgs uuid[]) returns table (org_id uuid, balance_micro bigint) language sql stable security invoker set search_path = ''
as $$ select b.org_id, b.balance_micro from public.org_balances b where b.org_id = any (p_orgs) $$;
create function public.billing_settings_get() returns public.billing_settings language sql stable security invoker set search_path = ''
as $$ select * from public.billing_settings where id = 1 $$;
revoke all on function public.billing_apply(uuid, text, bigint, text, text, jsonb), public.billing_balances(uuid[]), public.billing_settings_get() from public, anon, authenticated;
grant execute on function private.billing_apply(uuid, text, bigint, text, text, jsonb, uuid) to service_role;
grant execute on function public.billing_apply(uuid, text, bigint, text, text, jsonb), public.billing_balances(uuid[]), public.billing_settings_get() to service_role;
-- service_role reaches the tables directly (it bypasses RLS) but the functions above are the supported path
grant usage on schema private to service_role;

-- ---------------------------------------------------------------- every organization gets billing rows (+ the free credit)
create function private.org_billing_init(p_org uuid, p_enforced boolean, p_grant_free boolean) returns void language plpgsql security definer set search_path = '' as $$
declare s public.billing_settings;
begin
  select * into s from public.billing_settings where id = 1;
  insert into public.org_billing (org_id, enforced) values (p_org, p_enforced) on conflict do nothing;
  insert into public.org_balances (org_id) values (p_org) on conflict do nothing;
  if p_grant_free and s.free_credit_usd > 0 and not (select free_credit_granted from public.org_billing where org_id = p_org) then
    perform private.billing_apply(p_org, 'free_credit', (s.free_credit_usd * 1000000)::bigint, 'free:' || p_org::text, 'welcome credit', '{}', null);
    update public.org_billing set free_credit_granted = true where org_id = p_org;
  end if;
end $$;
revoke all on function private.org_billing_init(uuid, boolean, boolean) from public, anon, authenticated;
create function private.orgs_billing_trigger() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform private.org_billing_init(new.id, (select enforce_for_new_orgs from public.billing_settings where id = 1), true);
  return new;
end $$;
revoke all on function private.orgs_billing_trigger() from public, anon, authenticated;
create trigger orgs_billing_init after insert on public.orgs for each row execute function private.orgs_billing_trigger();
-- organizations that already exist are GRANDFATHERED: no credit checks, no free credit (switch on per org by a platform admin)
select private.org_billing_init(o.id, false, false) from public.orgs o;

-- ---------------------------------------------------------------- read access for the people who handle money
alter table public.billing_settings enable row level security;   alter table public.billing_settings force row level security;
alter table public.platform_admins enable row level security;    alter table public.platform_admins force row level security;
alter table public.org_billing enable row level security;        alter table public.org_billing force row level security;
alter table public.org_balances enable row level security;       alter table public.org_balances force row level security;
alter table public.credit_ledger enable row level security;      alter table public.credit_ledger force row level security;
alter table public.payments enable row level security;           alter table public.payments force row level security;
alter table public.payment_events enable row level security;     alter table public.payment_events force row level security;
revoke all on public.billing_settings, public.platform_admins, public.org_billing, public.org_balances, public.credit_ledger, public.payments, public.payment_events from anon, authenticated;
grant select on public.org_billing, public.org_balances, public.credit_ledger, public.payments to authenticated;
create policy org_billing_select on public.org_billing for select to authenticated using (private.has_role(org_id, array['owner','admin','billing']));
create policy org_balances_select on public.org_balances for select to authenticated using (private.has_role(org_id, array['owner','admin','billing']));
create policy credit_ledger_select on public.credit_ledger for select to authenticated using (private.has_role(org_id, array['owner','admin','billing']));
create policy payments_select on public.payments for select to authenticated using (private.has_role(org_id, array['owner','admin','billing']));
-- billing_settings, platform_admins, payment_events: no policy, no grant: only service role / definer functions

create function private.is_platform_admin() returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (select 1 from public.platform_admins p where p.user_id = (select auth.uid()))
$$;
revoke all on function private.is_platform_admin() from public, anon;
grant execute on function private.is_platform_admin() to authenticated;
create function public.is_platform_admin() returns boolean language sql stable security invoker set search_path = '' as $$ select private.is_platform_admin() $$;
revoke all on function public.is_platform_admin() from public, anon;
grant execute on function public.is_platform_admin() to authenticated;

create function public.can_manage_billing(p_org uuid) returns boolean language sql stable security invoker set search_path = ''
as $$ select private.has_role(p_org, array['owner','admin','billing']) $$;
revoke all on function public.can_manage_billing(uuid) from public, anon;
grant execute on function public.can_manage_billing(uuid) to authenticated;

-- what an organization pays: visible to every member (pricing is not a secret)
create function private.billing_pricing(p_org uuid)
returns table (markup_pct numeric, byok_fee_pct numeric, free_credit_usd numeric, min_topup_usd numeric, max_topup_usd numeric, enforced boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_role(p_org, array['owner','admin','developer','analyst','billing']) then raise exception 'not a member of this organization' using errcode = '42501'; end if;
  return query select coalesce(ob.markup_pct, s.default_markup_pct), coalesce(ob.byok_fee_pct, s.default_byok_fee_pct), s.free_credit_usd, s.min_topup_usd, s.max_topup_usd, coalesce(ob.enforced, false)
    from public.billing_settings s left join public.org_billing ob on ob.org_id = p_org where s.id = 1;
end $$;
revoke all on function private.billing_pricing(uuid) from public, anon;
grant execute on function private.billing_pricing(uuid) to authenticated;
create function public.billing_pricing(p_org uuid)
returns table (markup_pct numeric, byok_fee_pct numeric, free_credit_usd numeric, min_topup_usd numeric, max_topup_usd numeric, enforced boolean)
language sql stable security invoker set search_path = '' as $$ select * from private.billing_pricing(p_org) $$;
revoke all on function public.billing_pricing(uuid) from public, anon;
grant execute on function public.billing_pricing(uuid) to authenticated;

-- ---------------------------------------------------------------- platform admin (operator) functions
create function private.platform_set_settings(p_markup numeric, p_byok numeric, p_free numeric, p_min numeric, p_max numeric, p_enforce boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  update public.billing_settings set default_markup_pct = p_markup, default_byok_fee_pct = p_byok, free_credit_usd = p_free, min_topup_usd = p_min, max_topup_usd = p_max,
    enforce_for_new_orgs = p_enforce, updated_at = now(), updated_by = (select auth.uid()) where id = 1;
end $$;
create function private.platform_set_org(p_org uuid, p_markup numeric, p_byok numeric, p_enforced boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  update public.org_billing set markup_pct = p_markup, byok_fee_pct = p_byok, enforced = p_enforced, updated_at = now() where org_id = p_org;
  if not found then raise exception 'unknown organization' using errcode = '22023'; end if;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (p_org, (select auth.uid()), 'billing.pricing_changed', 'org_billing', p_org::text, jsonb_build_object('markup_pct', p_markup, 'byok_fee_pct', p_byok, 'enforced', p_enforced));
end $$;
create function private.platform_grant(p_org uuid, p_usd numeric, p_note text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  if p_usd = 0 or abs(p_usd) > 100000 then raise exception 'amount must be non-zero and at most 100000 USD' using errcode = '22023'; end if;
  select * into r from private.billing_apply(p_org, 'adjustment', (p_usd * 1000000)::bigint, 'grant:' || gen_random_uuid()::text, left(coalesce(p_note, ''), 200), '{}', (select auth.uid()));
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (p_org, (select auth.uid()), 'billing.credit_adjusted', 'org_balances', p_org::text, jsonb_build_object('usd', p_usd, 'note', left(coalesce(p_note, ''), 200)));
  return r.balance;
end $$;
create function private.platform_list_orgs() returns table (org_id uuid, org_name text, markup_pct numeric, byok_fee_pct numeric, enforced boolean, balance_micro bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  return query select o.id, o.name, ob.markup_pct, ob.byok_fee_pct, ob.enforced, coalesce(b.balance_micro, 0)
    from public.orgs o left join public.org_billing ob on ob.org_id = o.id left join public.org_balances b on b.org_id = o.id order by o.created_at desc limit 500;
end $$;
create function private.platform_get_settings() returns public.billing_settings language plpgsql stable security definer set search_path = '' as $$
declare s public.billing_settings;
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  select * into s from public.billing_settings where id = 1;
  return s;
end $$;
revoke all on function private.platform_set_settings(numeric, numeric, numeric, numeric, numeric, boolean), private.platform_set_org(uuid, numeric, numeric, boolean),
  private.platform_grant(uuid, numeric, text), private.platform_list_orgs(), private.platform_get_settings() from public, anon;
grant execute on function private.platform_set_settings(numeric, numeric, numeric, numeric, numeric, boolean), private.platform_set_org(uuid, numeric, numeric, boolean),
  private.platform_grant(uuid, numeric, text), private.platform_list_orgs(), private.platform_get_settings() to authenticated;
create function public.platform_set_settings(p_markup numeric, p_byok numeric, p_free numeric, p_min numeric, p_max numeric, p_enforce boolean) returns void language sql security invoker set search_path = '' as $$ select private.platform_set_settings(p_markup, p_byok, p_free, p_min, p_max, p_enforce) $$;
create function public.platform_set_org(p_org uuid, p_markup numeric, p_byok numeric, p_enforced boolean) returns void language sql security invoker set search_path = '' as $$ select private.platform_set_org(p_org, p_markup, p_byok, p_enforced) $$;
create function public.platform_grant(p_org uuid, p_usd numeric, p_note text) returns bigint language sql security invoker set search_path = '' as $$ select private.platform_grant(p_org, p_usd, p_note) $$;
create function public.platform_list_orgs() returns table (org_id uuid, org_name text, markup_pct numeric, byok_fee_pct numeric, enforced boolean, balance_micro bigint) language sql stable security invoker set search_path = '' as $$ select * from private.platform_list_orgs() $$;
create function public.platform_get_settings() returns public.billing_settings language sql stable security invoker set search_path = '' as $$ select * from private.platform_get_settings() $$;
revoke all on function public.platform_set_settings(numeric, numeric, numeric, numeric, numeric, boolean), public.platform_set_org(uuid, numeric, numeric, boolean),
  public.platform_grant(uuid, numeric, text), public.platform_list_orgs(), public.platform_get_settings() from public, anon;
grant execute on function public.platform_set_settings(numeric, numeric, numeric, numeric, numeric, boolean), public.platform_set_org(uuid, numeric, numeric, boolean),
  public.platform_grant(uuid, numeric, text), public.platform_list_orgs(), public.platform_get_settings() to authenticated;
