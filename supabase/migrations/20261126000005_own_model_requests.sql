-- Module F8 (Phase 5): a customer's request for their own fine-tuned model, and the status machine it moves through.
--   * own_model_requests / own_model_events: members READ; nobody writes directly. Every change goes through the functions below, which check the
--     role and allow only the moves in the table inside private.own_model_move (the one place where later modules hang their side effects:
--     F10b charges and refunds, F12 creates the model on delivery, F13 gates "live").
--   * Submitting a request FREEZES the chosen dataset (it must not change while it is being trained on).
--   * Accepting a quote changes the status only. Credits are charged and refunded in F10b: until then nothing is billed.
--
--   from \ to    quoted  accepted  training  delivered  live  retired  rejected  failed  cancelled
--   requested      op                                            op       op                 cust
--   quoted         op     cust                                   op       op                 cust   (a new quote replaces the old one)
--   accepted                       op                            op       op                 cust
--   training                                 op                                    op
--   delivered                                          op                          op
--   live                                                       op

create table public.own_model_requests (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references public.orgs(id) on delete cascade,
  project_id          uuid not null references public.projects(id) on delete cascade,
  name                text not null check (name ~ '^[a-z0-9][a-z0-9._-]{0,59}$'),                    -- becomes the model name <name>-v1 on delivery
  dataset_id          uuid references public.datasets(id) on delete set null,
  dataset_name        text not null,
  dataset_version     int not null,
  train_examples      int not null check (train_examples >= 1),
  held_out_examples   int not null default 0 check (held_out_examples >= 0),
  base_model_id       uuid not null references public.tunable_base_models(id) on delete restrict,
  base_model_repo     text not null,                                                                   -- what it was when asked for (the operator may edit the list later)
  base_model_label    text not null,
  source_model        text not null check (private.valid_model_name(source_model)),                   -- the public model it replaces and falls back to
  goal                text not null check (goal in ('cheaper', 'faster', 'better')),
  note                text check (length(note) <= 1000),
  status              text not null default 'requested' check (status in ('requested', 'quoted', 'accepted', 'training', 'delivered', 'live', 'retired', 'rejected', 'failed', 'cancelled')),
  train_price_usd     numeric(12, 4) check (train_price_usd >= 0),
  input_price_per_1m  numeric(12, 6) check (input_price_per_1m >= 0),
  output_price_per_1m numeric(12, 6) check (output_price_per_1m >= 0),
  quote_note          text check (length(quote_note) <= 1000),
  quoted_at           timestamptz,
  accepted_at         timestamptz,
  created_by          uuid default auth.uid() references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (status not in ('quoted', 'accepted', 'training', 'delivered', 'live') or (train_price_usd is not null and input_price_per_1m is not null and output_price_per_1m is not null))
);
create unique index own_model_requests_open_name on public.own_model_requests (org_id, name) where status not in ('cancelled', 'rejected', 'failed', 'retired');
create index own_model_requests_org on public.own_model_requests (org_id, created_at desc);
create index own_model_requests_project on public.own_model_requests (project_id, created_at desc);

create table public.own_model_events (
  id          bigint generated always as identity primary key,
  request_id  uuid not null references public.own_model_requests(id) on delete cascade,
  org_id      uuid not null references public.orgs(id) on delete cascade,
  from_status text,
  to_status   text not null,
  actor       uuid references auth.users(id) on delete set null,
  actor_kind  text not null check (actor_kind in ('customer', 'operator', 'system')),
  note        text check (length(note) <= 1000),                -- written for the customer to read
  created_at  timestamptz not null default now()
);
create index own_model_events_request on public.own_model_events (request_id, id);

create function private.own_model_events_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then raise exception 'the request history is append-only'; end if;
  -- DELETE only as part of deleting the request or the organization (the parent row is already gone in a cascade)
  if exists (select 1 from public.own_model_requests r where r.id = old.request_id) then raise exception 'the request history is append-only'; end if;
  return old;
end $$;
revoke all on function private.own_model_events_immutable() from public, anon, authenticated;
create trigger own_model_events_no_change before update or delete on public.own_model_events for each row execute function private.own_model_events_immutable();

alter table public.own_model_requests enable row level security;  alter table public.own_model_requests force row level security;
alter table public.own_model_events enable row level security;    alter table public.own_model_events force row level security;
revoke all on public.own_model_requests, public.own_model_events from anon, authenticated;
grant select on public.own_model_requests, public.own_model_events to authenticated;
create policy own_model_requests_select on public.own_model_requests for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy own_model_events_select on public.own_model_events for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));

-- ---------------------------------------------------------------- the status machine (internal: only the wrappers below call it)
create function private.own_model_move(p_request uuid, p_to text, p_kind text, p_note text) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_ok boolean; v_from text;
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
  update public.own_model_requests set status = p_to, updated_at = now(), accepted_at = case when p_to = 'accepted' then now() else accepted_at end where id = r.id returning * into r;
  insert into public.own_model_events (request_id, org_id, from_status, to_status, actor, actor_kind, note)
  values (r.id, r.org_id, v_from, p_to, (select auth.uid()), p_kind, nullif(btrim(p_note), ''));
  return r;
end $$;
revoke all on function private.own_model_move(uuid, text, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------- customers (owner/admin/developer submit and cancel; owner/admin accept a quote)
create function private.request_own_model(p_project uuid, p_name text, p_dataset uuid, p_base uuid, p_source text, p_goal text, p_note text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; d public.datasets; b public.tunable_base_models; v_train int; v_held int; v_id uuid; v_name text := btrim(coalesce(p_name, ''));
begin
  select org_id into v_org from public.projects where id = p_project;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin', 'developer']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_name !~ '^[a-z0-9][a-z0-9._-]{0,59}$' then
    raise exception 'the name can use lowercase letters, digits, . _ and - (up to 60 characters) and must start with a letter or digit' using errcode = '22023';
  end if;
  if p_goal is null or p_goal not in ('cheaper', 'faster', 'better') then raise exception 'the goal must be cheaper, faster or better' using errcode = '22023'; end if;
  if length(p_note) > 1000 then raise exception 'the note can be up to 1,000 characters' using errcode = '22023'; end if;
  select * into d from public.datasets where id = p_dataset and project_id = p_project and org_id = v_org;
  if not found then raise exception 'that dataset is not in this project' using errcode = '22023'; end if;
  if d.purpose <> 'training' then raise exception 'only datasets built as training datasets can be used: build one on the Training data page' using errcode = '22023'; end if;
  select * into b from public.tunable_base_models where id = p_base and enabled;
  if not found then raise exception 'that base model is not available right now' using errcode = '22023'; end if;
  if not exists (select 1 from public.models m where m.owner_org_id is null and m.enabled and m.public_name = p_source) then
    raise exception 'the model it replaces must be one of the public models' using errcode = '22023';
  end if;
  select count(*) filter (where included and not held_out), count(*) filter (where included and held_out) into v_train, v_held from public.dataset_items where dataset_id = d.id;
  if v_train < b.min_examples then raise exception '% needs at least % training examples; this dataset has %', b.display_name, b.min_examples, v_train using errcode = '22023'; end if;
  if v_train > b.max_examples then raise exception '% takes at most % training examples; this dataset has %. Build a smaller dataset.', b.display_name, b.max_examples, v_train using errcode = '22023'; end if;
  begin
    insert into public.own_model_requests (org_id, project_id, name, dataset_id, dataset_name, dataset_version, train_examples, held_out_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, note)
    values (v_org, p_project, v_name, d.id, d.name, d.version, v_train, v_held, b.id, b.hf_repo, b.display_name, p_source, p_goal, nullif(btrim(p_note), '')) returning id into v_id;
  exception when unique_violation then
    raise exception 'you already have an open request with this name' using errcode = '22023';
  end;
  update public.datasets set frozen = true where id = d.id and not frozen;     -- it must not change while it is being trained on
  insert into public.own_model_events (request_id, org_id, from_status, to_status, actor, actor_kind, note) values (v_id, v_org, null, 'requested', (select auth.uid()), 'customer', null);
  return v_id;
end $$;

create function private.own_model_accept_quote(p_request uuid) returns public.own_model_requests language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.own_model_requests where id = p_request;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return private.own_model_move(p_request, 'accepted', 'customer', null);
end $$;

create function private.own_model_cancel(p_request uuid, p_note text default null) returns public.own_model_requests language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.own_model_requests where id = p_request;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin', 'developer']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return private.own_model_move(p_request, 'cancelled', 'customer', p_note);
end $$;

-- ---------------------------------------------------------------- operator (platform admins only)
create function private.platform_own_model_quote(p_request uuid, p_train numeric, p_input numeric, p_output numeric, p_note text default null) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests;
begin
  perform private.platform_guard();
  if p_train is null or p_input is null or p_output is null or p_train < 0 or p_input < 0 or p_output < 0 then
    raise exception 'a quote needs a training price and input and output prices, each 0 or more' using errcode = '22023';
  end if;
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status not in ('requested', 'quoted') then raise exception 'a request that is % cannot be quoted', r.status using errcode = 'P0001'; end if;
  update public.own_model_requests set train_price_usd = p_train, input_price_per_1m = p_input, output_price_per_1m = p_output, quote_note = nullif(btrim(p_note), ''), quoted_at = now() where id = p_request;
  return private.own_model_move(p_request, 'quoted', 'operator', p_note);
end $$;

create function private.platform_own_model_move(p_request uuid, p_to text, p_note text default null) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  if p_to = 'quoted' then raise exception 'use platform_own_model_quote to quote a request' using errcode = '22023'; end if;
  return private.own_model_move(p_request, p_to, 'operator', p_note);
end $$;

revoke all on function private.request_own_model(uuid, text, uuid, uuid, text, text, text), private.own_model_accept_quote(uuid), private.own_model_cancel(uuid, text),
  private.platform_own_model_quote(uuid, numeric, numeric, numeric, text), private.platform_own_model_move(uuid, text, text) from public, anon;
grant execute on function private.request_own_model(uuid, text, uuid, uuid, text, text, text), private.own_model_accept_quote(uuid), private.own_model_cancel(uuid, text),
  private.platform_own_model_quote(uuid, numeric, numeric, numeric, text), private.platform_own_model_move(uuid, text, text) to authenticated;

create function public.request_own_model(p_project uuid, p_name text, p_dataset uuid, p_base uuid, p_source text, p_goal text, p_note text default null) returns uuid
language sql security invoker set search_path = '' as $$ select private.request_own_model(p_project, p_name, p_dataset, p_base, p_source, p_goal, p_note) $$;
create function public.own_model_accept_quote(p_request uuid) returns public.own_model_requests language sql security invoker set search_path = '' as $$ select * from private.own_model_accept_quote(p_request) $$;
create function public.own_model_cancel(p_request uuid, p_note text default null) returns public.own_model_requests language sql security invoker set search_path = '' as $$ select * from private.own_model_cancel(p_request, p_note) $$;
create function public.platform_own_model_quote(p_request uuid, p_train numeric, p_input numeric, p_output numeric, p_note text default null) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_own_model_quote(p_request, p_train, p_input, p_output, p_note) $$;
create function public.platform_own_model_move(p_request uuid, p_to text, p_note text default null) returns public.own_model_requests
language sql security invoker set search_path = '' as $$ select * from private.platform_own_model_move(p_request, p_to, p_note) $$;
revoke all on function public.request_own_model(uuid, text, uuid, uuid, text, text, text), public.own_model_accept_quote(uuid), public.own_model_cancel(uuid, text),
  public.platform_own_model_quote(uuid, numeric, numeric, numeric, text), public.platform_own_model_move(uuid, text, text) from public, anon;
grant execute on function public.request_own_model(uuid, text, uuid, uuid, text, text, text), public.own_model_accept_quote(uuid), public.own_model_cancel(uuid, text),
  public.platform_own_model_quote(uuid, numeric, numeric, numeric, text), public.platform_own_model_move(uuid, text, text) to authenticated;
