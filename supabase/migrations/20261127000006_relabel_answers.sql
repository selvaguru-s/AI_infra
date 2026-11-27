-- Module F6 (Phase 5): better answers. When a customer builds a training dataset they may have the answers they would otherwise drop (a thumbs-down, a score below the
-- minimum) rewritten by a stronger TEACHER model.
--   * dataset_items.relabelled_by: the teacher that wrote the expected answer (original_answer keeps what the model said in production). A new version keeps it.
--   * teacher_models: the models customers may pick as teacher. The OPERATOR switches a model on after confirming that its provider's terms allow training other
--     models on its answers (the same idea as the licence confirmation for base models, F7). Nothing is offered until then. No policies, no grants: every read and
--     write goes through the functions below.
--   * A relabel build must name an allowed teacher, a budget cap and the cost estimate the customer confirmed: the database refuses the row otherwise, so no API
--     call can start spending without them. The worker enforces the cap while it runs.

alter table public.dataset_items add column relabelled_by text check (relabelled_by is null or (length(relabelled_by) <= 100 and private.valid_model_name(relabelled_by)));

create or replace function public.dataset_new_version(p_dataset uuid) returns uuid language plpgsql security invoker set search_path = '' as $$
declare src public.datasets; new_id uuid;
begin
  select * into src from public.datasets where id = p_dataset; -- RLS: only a dataset this user can see
  if not found then raise exception 'dataset not found' using errcode = 'P0002'; end if;
  insert into public.datasets (org_id, project_id, name, version, parent_id, source, purpose)
  values (src.org_id, src.project_id, src.name,
          (select max(version) + 1 from public.datasets where project_id = src.project_id and name = src.name), src.id, src.source, src.purpose)
  returning id into new_id;
  insert into public.dataset_items (org_id, dataset_id, input_messages, original_answer, expected_answer, label, included, source_request_id, held_out, relabelled_by)
  select org_id, new_id, input_messages, original_answer, expected_answer, label, included, source_request_id, held_out, relabelled_by from public.dataset_items where dataset_id = src.id;
  return new_id;
end $$;

create table public.teacher_models (
  model                text primary key check (private.valid_model_name(model)),       -- the public model's name
  enabled              boolean not null default false,
  terms_confirmed_at   timestamptz,
  terms_confirmed_by   uuid references auth.users (id) on delete set null,
  note                 text check (note is null or length(note) <= 500),
  updated_at           timestamptz not null default now(),
  check (not enabled or (terms_confirmed_at is not null and terms_confirmed_by is not null))
);
alter table public.teacher_models enable row level security; alter table public.teacher_models force row level security;
revoke all on public.teacher_models from anon, authenticated;

-- what a signed-in customer may pick: only the names
create function private.teacher_models() returns table (model text) language sql stable security definer set search_path = '' as $$
  select t.model from public.teacher_models t join public.models m on m.public_name = t.model and m.owner_org_id is null and m.enabled
   where t.enabled and auth.uid() is not null order by t.model
$$;
revoke all on function private.teacher_models() from public, anon;
grant execute on function private.teacher_models() to authenticated;
create function public.teacher_models() returns table (model text) language sql stable security invoker set search_path = '' as $$ select * from private.teacher_models() $$;
revoke all on function public.teacher_models() from public, anon;
grant execute on function public.teacher_models() to authenticated;

-- the operator's list: every public chat model with its state
create function private.platform_list_teacher_models() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  return coalesce((select jsonb_agg(jsonb_build_object('model', m.public_name, 'display_name', m.display_name, 'enabled', coalesce(t.enabled, false), 'terms_confirmed_at', t.terms_confirmed_at,
                    'terms_confirmed_by_email', (select email from auth.users where id = t.terms_confirmed_by), 'note', t.note) order by coalesce(t.enabled, false) desc, m.public_name)
                     from public.models m left join public.teacher_models t on t.model = m.public_name
                    where m.owner_org_id is null and m.enabled and coalesce((m.capabilities ->> 'chat')::boolean, false)), '[]');
end $$;
create function private.platform_set_teacher_model(p_model text, p_enabled boolean, p_terms_checked boolean default false, p_note text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.teacher_models;
begin
  perform private.platform_guard();
  if p_enabled is null then raise exception 'say whether the model is on or off' using errcode = '22023'; end if;
  if not exists (select 1 from public.models m where m.public_name = p_model and m.owner_org_id is null and m.enabled and coalesce((m.capabilities ->> 'chat')::boolean, false)) then
    raise exception 'that is not a public chat model that is switched on' using errcode = '22023';
  end if;
  if p_enabled and p_terms_checked is not true then
    raise exception 'confirm that the provider''s terms allow training other models on this model''s answers before you switch it on' using errcode = '22023';
  end if;
  insert into public.teacher_models (model, enabled, terms_confirmed_at, terms_confirmed_by, note)
  values (p_model, p_enabled, case when p_enabled then now() end, case when p_enabled then (select auth.uid()) end, nullif(btrim(p_note), ''))
  on conflict (model) do update set enabled = excluded.enabled, updated_at = now(), note = coalesce(excluded.note, public.teacher_models.note),
    terms_confirmed_at = case when excluded.enabled then now() else public.teacher_models.terms_confirmed_at end,
    terms_confirmed_by = case when excluded.enabled then (select auth.uid()) else public.teacher_models.terms_confirmed_by end
  returning * into r;
  return to_jsonb(r);
end $$;
revoke all on function private.platform_list_teacher_models(), private.platform_set_teacher_model(text, boolean, boolean, text) from public, anon;
grant execute on function private.platform_list_teacher_models(), private.platform_set_teacher_model(text, boolean, boolean, text) to authenticated;
create function public.platform_list_teacher_models() returns jsonb language sql stable security invoker set search_path = '' as $$ select private.platform_list_teacher_models() $$;
create function public.platform_set_teacher_model(p_model text, p_enabled boolean, p_terms_checked boolean default false, p_note text default null) returns jsonb
language sql security invoker set search_path = '' as $$ select private.platform_set_teacher_model(p_model, p_enabled, p_terms_checked, p_note) $$;
revoke all on function public.platform_list_teacher_models(), public.platform_set_teacher_model(text, boolean, boolean, text) from public, anon;
grant execute on function public.platform_list_teacher_models(), public.platform_set_teacher_model(text, boolean, boolean, text) to authenticated;

-- ---------------------------------------------------------------- a relabel build needs an allowed teacher, a cap and the confirmed estimate
create or replace function private.dataset_builds_guard() returns trigger language plpgsql security definer set search_path = '' as $$
declare rl jsonb;
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.projects p where p.id = new.project_id and p.org_id = new.org_id) then
      raise exception 'project belongs to another organization' using errcode = '23514';
    end if;
    if new.params ? 'relabel' then
      rl := new.params -> 'relabel';
      if jsonb_typeof(rl) <> 'object' or not (rl ? 'model' and rl ? 'max_cost_usd' and rl ? 'estimate_usd')
         or jsonb_typeof(rl -> 'model') <> 'string' or jsonb_typeof(rl -> 'max_cost_usd') <> 'number' or jsonb_typeof(rl -> 'estimate_usd') <> 'number' then
        raise exception 'rewriting answers needs a teacher model, a budget cap and the cost estimate you confirmed' using errcode = '22023';
      end if;
      if (rl ->> 'max_cost_usd')::numeric <= 0 or (rl ->> 'max_cost_usd')::numeric > 1000 or (rl ->> 'estimate_usd')::numeric < 0 then
        raise exception 'the budget cap must be more than 0 and at most 1,000 dollars' using errcode = '22023';
      end if;
      if not exists (select 1 from public.teacher_models t where t.model = rl ->> 'model' and t.enabled) then
        raise exception 'that model is not offered for rewriting answers' using errcode = '22023';
      end if;
    end if;
  elsif new.org_id <> old.org_id or new.project_id <> old.project_id then
    raise exception 'org and project cannot change' using errcode = '42501';
  end if;
  return new;
end $$;
