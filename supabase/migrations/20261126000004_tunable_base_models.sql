-- Module F7 (Phase 5): the operator's list of open-source base models customers may ask us to fine-tune.
--   * tunable_base_models: managed ONLY by platform admins (functions below). Nobody reads the table directly; customers get the ENABLED rows
--     (without the operator's notes) through public.tunable_base_models().
--   * A model cannot be switched on until its licence is confirmed (licence name, link and the date it was checked): the licence decides whether we
--     may host it for customers.
--   * tunable_base_model_changes: who changed what, read through platform_list_base_models (not part of catalog_changes: its undo logic is for the
--     provider catalog only).

create table public.tunable_base_models (
  id                  uuid primary key default gen_random_uuid(),
  hf_repo             text not null unique check (hf_repo ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$'),   -- e.g. Qwen/Qwen2.5-7B-Instruct
  display_name        text not null check (length(btrim(display_name)) between 1 and 100),
  family              text check (length(family) <= 60),
  params_b            numeric(7, 2) check (params_b is null or params_b > 0),                 -- billions of parameters
  context_length      int check (context_length is null or context_length between 256 and 10000000),
  good_for            text[] not null default '{}' check (cardinality(good_for) <= 20),
  min_examples        int not null default 100 check (min_examples >= 1),
  max_examples        int not null default 20000 check (max_examples >= min_examples),
  license             text check (length(license) <= 100),
  license_url         text check (license_url is null or (license_url ~ '^https://[^ ]+$' and length(license_url) <= 500)),
  license_checked_at  date,
  train_price_usd_per_1k numeric(12, 4) not null default 0 check (train_price_usd_per_1k >= 0),   -- suggested training price per 1,000 examples
  input_price_per_1m  numeric(12, 6) not null default 0 check (input_price_per_1m >= 0),         -- suggested per-token prices of the finished model
  output_price_per_1m numeric(12, 6) not null default 0 check (output_price_per_1m >= 0),
  notes               text check (length(notes) <= 1000),                                         -- the operator's own notes, never shown to customers
  enabled             boolean not null default false,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  updated_by          uuid references auth.users(id) on delete set null,
  check (not enabled or (license is not null and license_url is not null and license_checked_at is not null))
);

create table public.tunable_base_model_changes (
  id       bigint generated always as identity primary key,
  at       timestamptz not null default now(),
  actor    uuid references auth.users(id) on delete set null,   -- null = a migration or the service role
  model_id uuid not null,
  label    text not null,
  action   text not null check (action in ('insert', 'update', 'enable', 'disable', 'delete')),
  before   jsonb,
  after    jsonb
);
create index tunable_base_model_changes_at on public.tunable_base_model_changes (id desc);

create function private.log_base_model_change() returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_noise text[] := array['updated_at', 'updated_by'];
  v_a jsonb; v_b jsonb; v_action text;
begin
  if tg_op = 'INSERT' then v_action := 'insert';
  elsif tg_op = 'DELETE' then v_action := 'delete';
  else
    v_a := v_old - v_noise; v_b := v_new - v_noise;
    if v_a = v_b then return null; end if;
    v_action := case when (v_a - 'enabled') = (v_b - 'enabled') then case when (v_new ->> 'enabled')::boolean then 'enable' else 'disable' end else 'update' end;
  end if;
  insert into public.tunable_base_model_changes (actor, model_id, label, action, before, after)
  values ((select auth.uid()), coalesce((v_new ->> 'id'), (v_old ->> 'id'))::uuid, coalesce(v_new ->> 'display_name', v_old ->> 'display_name'), v_action, v_old, v_new);
  return null;
end $$;
revoke all on function private.log_base_model_change() from public, anon, authenticated;
create trigger tunable_base_models_changes after insert or update or delete on public.tunable_base_models for each row execute function private.log_base_model_change();

-- no policies, no grants: every read and write goes through the functions below
alter table public.tunable_base_models enable row level security;         alter table public.tunable_base_models force row level security;
alter table public.tunable_base_model_changes enable row level security;  alter table public.tunable_base_model_changes force row level security;
revoke all on public.tunable_base_models, public.tunable_base_model_changes from anon, authenticated;

-- ---------------------------------------------------------------- customers: the enabled models, without the operator's notes
create function private.tunable_base_models() returns table (id uuid, display_name text, hf_repo text, family text, params_b numeric, context_length int, good_for text[],
  min_examples int, max_examples int, license text, license_url text, train_price_usd_per_1k numeric, input_price_per_1m numeric, output_price_per_1m numeric)
language sql stable security definer set search_path = '' as $$
  select b.id, b.display_name, b.hf_repo, b.family, b.params_b, b.context_length, b.good_for, b.min_examples, b.max_examples, b.license, b.license_url,
         b.train_price_usd_per_1k, b.input_price_per_1m, b.output_price_per_1m
    from public.tunable_base_models b where b.enabled and (select auth.uid()) is not null order by b.params_b nulls last, b.display_name
$$;
revoke all on function private.tunable_base_models() from public, anon;
grant execute on function private.tunable_base_models() to authenticated;
create function public.tunable_base_models() returns table (id uuid, display_name text, hf_repo text, family text, params_b numeric, context_length int, good_for text[],
  min_examples int, max_examples int, license text, license_url text, train_price_usd_per_1k numeric, input_price_per_1m numeric, output_price_per_1m numeric)
language sql stable security invoker set search_path = '' as $$ select * from private.tunable_base_models() $$;
revoke all on function public.tunable_base_models() from public, anon;
grant execute on function public.tunable_base_models() to authenticated;

-- ---------------------------------------------------------------- operator functions (platform admins only: 42501 for anyone else)
create function private.platform_list_base_models() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  return jsonb_build_object(
    'models', (select coalesce(jsonb_agg(to_jsonb(b) order by b.enabled desc, b.params_b nulls last, b.display_name), '[]') from public.tunable_base_models b),
    'changes', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'at', c.at, 'actor_email', u.email, 'label', c.label, 'action', c.action) order by c.id desc), '[]')
                  from (select * from public.tunable_base_model_changes order by id desc limit 30) c left join auth.users u on u.id = c.actor));
end $$;

-- p_id null = create (hf_repo and display_name required); else change only the keys that are present. A JSON null clears an optional field.
create function private.platform_save_base_model(p_id uuid, p_data jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r public.tunable_base_models;
  k text;
  v_num text[] := array['params_b', 'context_length', 'min_examples', 'max_examples', 'train_price_usd_per_1k', 'input_price_per_1m', 'output_price_per_1m'];
begin
  perform private.platform_guard();
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'send the fields as a JSON object' using errcode = '22023'; end if;
  foreach k in array v_num loop
    if p_data ? k and jsonb_typeof(p_data -> k) not in ('number', 'null') then raise exception '% must be a number', k using errcode = '22023'; end if;
  end loop;
  if p_data ? 'good_for' and jsonb_typeof(p_data -> 'good_for') not in ('array', 'null') then raise exception 'good_for must be a list of words' using errcode = '22023'; end if;
  if p_data ? 'enabled' and jsonb_typeof(p_data -> 'enabled') <> 'boolean' then raise exception 'enabled must be true or false' using errcode = '22023'; end if;
  if p_data ? 'license_checked_at' and p_data ->> 'license_checked_at' is not null and (p_data ->> 'license_checked_at') !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'the licence check date must look like 2026-11-26' using errcode = '22023';
  end if;

  if p_id is null then
    if private.pj_text(p_data, 'hf_repo') is null or private.pj_text(p_data, 'display_name') is null then
      raise exception 'a base model needs its Hugging Face name (like Qwen/Qwen2.5-7B-Instruct) and a display name' using errcode = '22023';
    end if;
    r.id := gen_random_uuid(); r.created_at := now();
    r.hf_repo := private.pj_text(p_data, 'hf_repo');
    r.display_name := private.pj_text(p_data, 'display_name');
    r.min_examples := 100; r.max_examples := 20000; r.good_for := '{}';
    r.train_price_usd_per_1k := 0; r.input_price_per_1m := 0; r.output_price_per_1m := 0; r.enabled := false;
  else
    select * into r from public.tunable_base_models where id = p_id for update;
    if not found then raise exception 'base model not found' using errcode = 'P0002'; end if;
  end if;

  if p_data ? 'hf_repo' and p_id is not null then r.hf_repo := private.pj_text(p_data, 'hf_repo'); end if;
  if p_data ? 'display_name' and p_id is not null then r.display_name := private.pj_text(p_data, 'display_name'); end if;
  if p_data ? 'family' then r.family := private.pj_text(p_data, 'family'); end if;
  if p_data ? 'params_b' then r.params_b := (p_data ->> 'params_b')::numeric; end if;
  if p_data ? 'context_length' then r.context_length := (p_data ->> 'context_length')::int; end if;
  if p_data ? 'good_for' then
    r.good_for := coalesce((select array_agg(distinct btrim(x) order by btrim(x)) from jsonb_array_elements_text(p_data -> 'good_for') x where btrim(x) <> ''), '{}');
  end if;
  if p_data ? 'min_examples' then r.min_examples := coalesce((p_data ->> 'min_examples')::int, r.min_examples); end if;
  if p_data ? 'max_examples' then r.max_examples := coalesce((p_data ->> 'max_examples')::int, r.max_examples); end if;
  if p_data ? 'license' then r.license := private.pj_text(p_data, 'license'); end if;
  if p_data ? 'license_url' then r.license_url := private.pj_text(p_data, 'license_url'); end if;
  if p_data ? 'license_checked_at' then r.license_checked_at := (p_data ->> 'license_checked_at')::date; end if;
  if p_data ? 'train_price_usd_per_1k' then r.train_price_usd_per_1k := coalesce((p_data ->> 'train_price_usd_per_1k')::numeric, r.train_price_usd_per_1k); end if;
  if p_data ? 'input_price_per_1m' then r.input_price_per_1m := coalesce((p_data ->> 'input_price_per_1m')::numeric, r.input_price_per_1m); end if;
  if p_data ? 'output_price_per_1m' then r.output_price_per_1m := coalesce((p_data ->> 'output_price_per_1m')::numeric, r.output_price_per_1m); end if;
  if p_data ? 'notes' then r.notes := private.pj_text(p_data, 'notes'); end if;
  if p_data ? 'enabled' then r.enabled := (p_data ->> 'enabled')::boolean; end if;

  -- friendly messages first (the table constraints are the backstop)
  if r.max_examples < r.min_examples then raise exception 'the most examples cannot be fewer than the fewest' using errcode = '22023'; end if;
  if r.enabled and (r.license is null or r.license_url is null or r.license_checked_at is null) then
    raise exception 'confirm the licence before switching this model on: fill in the licence name, its link and the date you checked it' using errcode = '22023';
  end if;
  r.updated_at := now(); r.updated_by := (select auth.uid());

  if p_id is null then
    insert into public.tunable_base_models values (r.*);
  else
    update public.tunable_base_models set hf_repo = r.hf_repo, display_name = r.display_name, family = r.family, params_b = r.params_b, context_length = r.context_length,
      good_for = r.good_for, min_examples = r.min_examples, max_examples = r.max_examples, license = r.license, license_url = r.license_url,
      license_checked_at = r.license_checked_at, train_price_usd_per_1k = r.train_price_usd_per_1k, input_price_per_1m = r.input_price_per_1m,
      output_price_per_1m = r.output_price_per_1m, notes = r.notes, enabled = r.enabled, updated_at = r.updated_at, updated_by = r.updated_by
     where id = r.id;
  end if;
  return to_jsonb((select b from public.tunable_base_models b where b.id = r.id));
exception when unique_violation then
  raise exception 'a base model with this Hugging Face name already exists' using errcode = '22023';
end $$;

revoke all on function private.platform_list_base_models(), private.platform_save_base_model(uuid, jsonb) from public, anon;
grant execute on function private.platform_list_base_models(), private.platform_save_base_model(uuid, jsonb) to authenticated;
create function public.platform_list_base_models() returns jsonb language sql stable security invoker set search_path = '' as $$ select private.platform_list_base_models() $$;
create function public.platform_save_base_model(p_id uuid, p_data jsonb) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_save_base_model(p_id, p_data) $$;
revoke all on function public.platform_list_base_models(), public.platform_save_base_model(uuid, jsonb) from public, anon;
grant execute on function public.platform_list_base_models(), public.platform_save_base_model(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------- placeholders (switched OFF; the operator confirms licences and numbers first)
insert into public.tunable_base_models (hf_repo, display_name, family, params_b, context_length, notes) values
  ('meta-llama/Llama-3.2-3B-Instruct', 'Llama 3.2 3B Instruct', 'llama', 3.21, 131072, 'Placeholder: confirm the licence, the sizes and the prices before switching on.'),
  ('Qwen/Qwen2.5-7B-Instruct', 'Qwen 2.5 7B Instruct', 'qwen', 7.61, 32768, 'Placeholder: confirm the licence, the sizes and the prices before switching on.'),
  ('mistralai/Mistral-7B-Instruct-v0.3', 'Mistral 7B Instruct v0.3', 'mistral', 7.25, 32768, 'Placeholder: confirm the licence, the sizes and the prices before switching on.'),
  ('microsoft/Phi-3.5-mini-instruct', 'Phi 3.5 mini Instruct', 'phi', 3.82, 131072, 'Placeholder: confirm the licence, the sizes and the prices before switching on.')
on conflict (hf_repo) do nothing;
