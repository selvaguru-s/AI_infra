-- Module F10a (Phase 5): the operator's queue of own-model requests and the audited export of a request's training data.
--   * platform_list_own_models / platform_get_own_model: platform admins only (42501 for everyone else); they read across organizations.
--   * platform_export_training_dataset: the dataset's training or held-out examples, only while the request is quoted, accepted or training.
--     EVERY export writes one row to own_model_exports (who, when, which request, which part, how many examples) in the same transaction.
--   * own_model_exports is append-only and nobody can read or write it through the API (the operator reads it through platform_get_own_model).

create table public.own_model_exports (
  id          bigint generated always as identity primary key,
  request_id  uuid not null references public.own_model_requests(id) on delete cascade,
  org_id      uuid not null references public.orgs(id) on delete cascade,
  actor       uuid references auth.users(id) on delete set null,
  part        text not null check (part in ('train', 'held_out')),
  row_count   int not null check (row_count >= 0),
  created_at  timestamptz not null default now()
);
create index own_model_exports_request on public.own_model_exports (request_id, id);

create function private.own_model_exports_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then raise exception 'the export log is append-only'; end if;
  if exists (select 1 from public.own_model_requests r where r.id = old.request_id) then raise exception 'the export log is append-only'; end if;
  return old;
end $$;
revoke all on function private.own_model_exports_immutable() from public, anon, authenticated;
create trigger own_model_exports_no_change before update or delete on public.own_model_exports for each row execute function private.own_model_exports_immutable();

alter table public.own_model_exports enable row level security; alter table public.own_model_exports force row level security;
revoke all on public.own_model_exports from anon, authenticated;     -- no policies and no grants: only the definer functions below touch it

-- ---------------------------------------------------------------- the queue
create function private.platform_list_own_models(p_status text default null) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  if p_status is not null and p_status not in ('requested', 'quoted', 'accepted', 'training', 'delivered', 'live', 'retired', 'rejected', 'failed', 'cancelled') then
    raise exception 'unknown status' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'counts', (select coalesce(jsonb_object_agg(s.status, s.n), '{}') from (select status, count(*) as n from public.own_model_requests group by status) s),
    'requests', (select coalesce(jsonb_agg(x order by x.created_at desc), '[]') from (
      select r.id, r.name, r.status, r.org_id, o.name as org_name, pr.name as project_name, u.email as customer_email, r.base_model_label, r.source_model, r.goal,
             r.dataset_name, r.dataset_version, r.train_examples, r.held_out_examples, r.train_price_usd, r.created_at, r.updated_at
        from public.own_model_requests r join public.orgs o on o.id = r.org_id join public.projects pr on pr.id = r.project_id left join auth.users u on u.id = r.created_by
       where p_status is null or r.status = p_status order by r.created_at desc limit 200) x));
end $$;

-- one request with its history, the dataset's health report, a small preview and the export log
create function private.platform_get_own_model(p_request uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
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
    'dataset_available', r.dataset_id is not null,
    'report', v_report,
    'preview', jsonb_build_object('train', coalesce(v_train, '[]'), 'held_out', coalesce(v_held, '[]')),
    'can_export', r.dataset_id is not null and r.status in ('quoted', 'accepted', 'training'),
    'exports', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.created_at, 'actor_email', u.email, 'part', x.part, 'row_count', x.row_count) order by x.id desc), '[]')
                  from (select * from public.own_model_exports where request_id = r.id order by id desc limit 30) x left join auth.users u on u.id = x.actor));
end $$;

-- The training ('train') or test ('held_out') examples of the request's frozen dataset, as [{messages, answer}], for the operator's training run.
create function private.platform_export_training_dataset(p_request uuid, p_part text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_rows jsonb;
begin
  perform private.platform_guard();
  if p_part is null or p_part not in ('train', 'held_out') then raise exception 'the part must be train or held_out' using errcode = '22023'; end if;
  select * into r from public.own_model_requests where id = p_request;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status not in ('quoted', 'accepted', 'training') then raise exception 'the data can only be exported while the request is quoted, accepted or in training (it is %)', r.status using errcode = 'P0001'; end if;
  if r.dataset_id is null then raise exception 'the customer deleted this dataset' using errcode = 'P0002'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('messages', i.input_messages, 'answer', i.answer) order by i.created_at, i.id), '[]') into v_rows
    from (select id, created_at, input_messages, coalesce(nullif(expected_answer, ''), original_answer) as answer from public.dataset_items
           where dataset_id = r.dataset_id and included and held_out = (p_part = 'held_out')) i
   where nullif(btrim(i.answer), '') is not null;
  insert into public.own_model_exports (request_id, org_id, actor, part, row_count) values (r.id, r.org_id, (select auth.uid()), p_part, jsonb_array_length(v_rows));
  return v_rows;
end $$;

revoke all on function private.platform_list_own_models(text), private.platform_get_own_model(uuid), private.platform_export_training_dataset(uuid, text) from public, anon;
grant execute on function private.platform_list_own_models(text), private.platform_get_own_model(uuid), private.platform_export_training_dataset(uuid, text) to authenticated;

create function public.platform_list_own_models(p_status text default null) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_list_own_models(p_status) $$;
create function public.platform_get_own_model(p_request uuid) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_get_own_model(p_request) $$;
create function public.platform_export_training_dataset(p_request uuid, p_part text) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_export_training_dataset(p_request, p_part) $$;
revoke all on function public.platform_list_own_models(text), public.platform_get_own_model(uuid), public.platform_export_training_dataset(uuid, text) from public, anon;
grant execute on function public.platform_list_own_models(text), public.platform_get_own_model(uuid), public.platform_export_training_dataset(uuid, text) to authenticated;
