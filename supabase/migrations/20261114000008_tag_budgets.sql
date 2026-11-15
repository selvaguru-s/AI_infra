-- Module 2.2: per-customer-tag monthly budgets. A request carrying the tag customer=acme (X-Gateway-Tags header or the key's
-- default tags) is refused with 402 once the org's budget for customer=acme is used up. Spend is counted in the gateway (Redis).
create table public.tag_budgets (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  tag_key text not null check (tag_key ~ '^[A-Za-z0-9_.-]{1,40}$'),
  tag_value text not null check (length(tag_value) between 1 and 100),
  monthly_budget_usd numeric(12,2) not null check (monthly_budget_usd >= 0),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, tag_key, tag_value)
);
create index tag_budgets_org_idx on public.tag_budgets (org_id);

alter table public.tag_budgets enable row level security;
alter table public.tag_budgets force row level security;
revoke all on public.tag_budgets from anon, authenticated;
grant select, insert, delete on public.tag_budgets to authenticated;
grant update (monthly_budget_usd) on public.tag_budgets to authenticated;   -- the tag itself is immutable: delete and recreate

create policy tag_budgets_select on public.tag_budgets for select to authenticated
  using (private.has_role(org_id, array['owner','admin','developer','analyst']));
create policy tag_budgets_insert on public.tag_budgets for insert to authenticated
  with check (private.has_role(org_id, array['owner','admin']) and created_by = (select auth.uid()));
create policy tag_budgets_update on public.tag_budgets for update to authenticated
  using (private.has_role(org_id, array['owner','admin']))
  with check (private.has_role(org_id, array['owner','admin']));
create policy tag_budgets_delete on public.tag_budgets for delete to authenticated
  using (private.has_role(org_id, array['owner','admin']));

-- the gateway loads every budget of an org with each key lookup: keep that list bounded
create function private.tag_budgets_limit() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.tag_budgets where org_id = new.org_id) >= 500 then
    raise exception 'an organization can have at most 500 tag budgets' using errcode = '54000';
  end if;
  return new;
end $$;
revoke all on function private.tag_budgets_limit() from public, anon, authenticated;
create trigger tag_budgets_cap before insert on public.tag_budgets for each row execute function private.tag_budgets_limit();

create function private.tag_budgets_touch() returns trigger language plpgsql as $$ begin new.updated_at = clock_timestamp(); return new; end $$;
create trigger tag_budgets_updated before update on public.tag_budgets for each row execute function private.tag_budgets_touch();
