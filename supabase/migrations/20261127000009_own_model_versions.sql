-- Module F16: a new version of an own model. A version is a NEW request with the same name and the next version number (v2, v3 ...), parent_id pointing at the one it
-- improves on. It goes through the same price, payment, training, delivery, quality check and go-live steps as v1 (so billing and refunds are unchanged); v1 stays
-- live until it is retired. The model is called <name>-v<version>. Before this module "-v1" was written into four functions; they are re-created below from their
-- current text with only that name changed (and the quality check of a new version also runs the live previous version, so "v2 against v1" is a measured number).

alter table public.own_model_requests
  add column version int not null default 1 check (version between 1 and 99),
  add column parent_id uuid references public.own_model_requests (id) on delete set null;
comment on column public.own_model_requests.version is 'v1, v2 ...: the model is called <name>-v<version>';
drop index public.own_model_requests_open_name;
create unique index own_model_requests_open_name on public.own_model_requests (org_id, name, version) where status not in ('cancelled', 'rejected', 'failed', 'retired');

-- the models a version's quality check runs: itself, the model it replaces, and the previous version when that one is live (it answers the same held-out examples)
create function private.own_model_check_candidates(r public.own_model_requests) returns text[] language plpgsql stable security definer set search_path = '' as $$
declare v_parent text;
begin
  select m.public_name into v_parent from public.own_model_requests p join public.models m on m.id = p.model_id
   where p.id = r.parent_id and p.status = 'live' and m.enabled and m.released;
  return array[r.name || '-v' || r.version, r.source_model] || case when v_parent is not null then array[v_parent] else '{}'::text[] end;
end $$;
revoke all on function private.own_model_check_candidates(public.own_model_requests) from public, anon, authenticated;

-- ---------------------------------------------------------------- the four functions that wrote -v1 (text of 20261127000005, only the name changed)
create or replace function private.own_model_gate_calc(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r public.own_model_requests; run public.eval_runs; v_own text; own_rows bigint; own_scored bigint; own_avg numeric; src_rows bigint; src_scored bigint; src_avg numeric;
  v_diff numeric; v_status text; v_reason text;
begin
  select * into r from public.own_model_requests where id = p_request;
  if not found then return null; end if;
  v_own := r.name || '-v' || r.version;
  if r.eval_run_id is not null then
    select * into run from public.eval_runs where id = r.eval_run_id;
    select count(*), count(e.score), round(avg(e.score), 4) into own_rows, own_scored, own_avg from public.eval_results e where e.run_id = r.eval_run_id and e.model = v_own;
    select count(*), count(e.score), round(avg(e.score), 4) into src_rows, src_scored, src_avg from public.eval_results e where e.run_id = r.eval_run_id and e.model = r.source_model;
  end if;
  if own_scored > 0 and src_scored > 0 then v_diff := round(own_avg - src_avg, 4); end if;   -- the numbers are shown whatever the state is
  if r.gate_overridden_at is not null then v_status := 'overridden'; v_reason := 'released after a manual review';
  elsif r.eval_run_id is null or run.id is null then v_status := 'none'; v_reason := 'no quality check was made for this model (the dataset had no held-out examples)';
  elsif run.status in ('queued', 'running') then v_status := 'pending'; v_reason := 'the check is running';
  elsif run.status in ('failed', 'cancelled') then v_status := 'error'; v_reason := 'the check did not finish' || coalesce(' (' || left(run.error, 120) || ')', '');
  elsif coalesce(src_rows, 0) = 0 or coalesce(own_rows, 0) = 0 or src_scored < 0.5 * src_rows then
    v_status := 'error'; v_reason := 'the check could not score enough answers of ' || r.source_model || ' (the reference), for example because the credit ran out';
  elsif own_scored < 0.9 * own_rows then
    v_status := 'failed'; v_reason := 'the model answered or was scored for only ' || own_scored || ' of ' || own_rows || ' examples';
  else
    if v_diff >= r.gate_tolerance then v_status := 'passed'; v_reason := 'the model scored ' || own_avg || ' and ' || r.source_model || ' scored ' || src_avg || ', within the allowed difference of ' || (-r.gate_tolerance);
    else v_status := 'failed'; v_reason := 'the model scored ' || own_avg || ' but ' || r.source_model || ' scored ' || src_avg || ' (allowed difference ' || (-r.gate_tolerance) || ')';
    end if;
  end if;
  return jsonb_build_object('status', v_status, 'reason', v_reason, 'own_name', v_own, 'source_name', r.source_model, 'own_avg', own_avg, 'source_avg', src_avg, 'diff', v_diff,
    'tolerance', r.gate_tolerance, 'own_rows', coalesce(own_rows, 0), 'own_scored', coalesce(own_scored, 0), 'source_rows', coalesce(src_rows, 0), 'source_scored', coalesce(src_scored, 0),
    'run_id', r.eval_run_id, 'run_status', run.status, 'run_total', run.progress_total, 'run_done', run.progress_done, 'judge_model', r.judge_model);
end $$;

create or replace function private.own_model_start_check(p_request uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_run uuid;
begin
  select * into r from public.own_model_requests where id = p_request;
  insert into public.eval_runs (org_id, project_id, dataset_id, name, candidates, judge_model, rubric_kind, rubric_text, compare_original, max_cost_usd, held_out_only)
  values (r.org_id, r.project_id, r.dataset_id, left('Quality check: ' || r.name || '-v' || r.version, 100), private.own_model_check_candidates(r), r.judge_model, 'correctness',
          'Judge whether the answer is factually correct and actually answers what the user asked. If an expected answer is given, the answer should say the same thing (wording may differ). Penalize wrong facts, made-up details and answers that miss the question.',
          false, 2, true)
  returning id into v_run;
  update public.own_model_requests set eval_run_id = v_run where id = r.id;
  return v_run;
end $$;

create or replace function private.platform_deliver_own_model(p_request uuid, p_provider text, p_adapter text, p_note text default null, p_judge text default null) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; b public.tunable_base_models; v_prov public.providers; v_adapter text := btrim(coalesce(p_adapter, '')); v_model uuid; v_name text; v_judge text;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status <> 'training' then raise exception 'a request that is % cannot be delivered (only one that is in training)', r.status using errcode = 'P0001'; end if;
  if r.model_id is not null then raise exception 'this request already has a model' using errcode = 'P0001'; end if;
  select * into v_prov from public.providers where id = p_provider;
  if not found or v_prov.adapter is distinct from 'selfhost' or not v_prov.enabled then
    raise exception 'choose a self-hosted server that is switched on' using errcode = '22023';
  end if;
  if v_adapter !~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$' then
    raise exception 'the name the server uses for this model has letters, digits and . _ : / @ + - only, no spaces' using errcode = '22023';
  end if;
  v_judge := coalesce(nullif(btrim(p_judge), ''), r.source_model);
  if not exists (select 1 from public.models m where m.public_name = v_judge and m.owner_org_id is null and m.enabled and coalesce((m.capabilities ->> 'chat')::boolean, false)) then
    raise exception 'the judge must be a public chat model that is switched on' using errcode = '22023';
  end if;
  v_name := r.name || '-v' || r.version;
  if exists (select 1 from public.models m where m.public_name = v_name and m.owner_org_id is null) then
    raise exception 'a public model is already called %', v_name using errcode = '22023';
  end if;
  select * into b from public.tunable_base_models where id = r.base_model_id;
  begin
    insert into public.models (public_name, owner_org_id, display_name, family, capabilities, kind, context_length, enabled, released, fallback_model)
    values (v_name, r.org_id, v_name, coalesce(b.family, r.base_model_label), '{"chat": true, "streaming": true}', 'chat', coalesce(b.context_length, 8192), true, false, r.source_model)
    returning id into v_model;
  exception when unique_violation then
    raise exception 'this organization already has a model called %', v_name using errcode = '22023';
  end;
  insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, region, trains_on_data, enabled, verified_at, deployed_at)
  values (v_model, p_provider, v_adapter, 1, r.input_price_per_1m, r.output_price_per_1m, 'global', false, true, now(), now());
  update public.own_model_requests set model_id = v_model, adapter_name = v_adapter, judge_model = v_judge where id = r.id;
  -- the quality check needs held-out examples; a dataset without any is delivered with no check (going live then needs an override with a reason)
  if r.dataset_id is not null and exists (select 1 from public.dataset_items i where i.dataset_id = r.dataset_id and i.included and i.held_out) then
    perform private.own_model_start_check(r.id);
  end if;
  return private.own_model_move(r.id, 'delivered', 'operator', p_note);
end $$;

create or replace function private.platform_override_own_model_gate(p_request uuid, p_reason text) returns public.own_model_requests
language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests; v_reason text := btrim(coalesce(p_reason, '')); v_before jsonb;
begin
  perform private.platform_guard();
  if length(v_reason) < 10 or length(v_reason) > 1000 then raise exception 'write the reason in at least 10 characters (it is kept in the audit log)' using errcode = '22023'; end if;
  select * into r from public.own_model_requests where id = p_request for update;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  if r.status <> 'delivered' then raise exception 'only a delivered model can be released this way (this request is %)', r.status using errcode = 'P0001'; end if;
  v_before := private.own_model_gate_calc(r.id);   -- the gate as it was when the operator decided
  update public.own_model_requests set gate_override_reason = v_reason, gate_overridden_by = (select auth.uid()), gate_overridden_at = now(), updated_at = now() where id = r.id returning * into r;
  insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
  values (r.org_id, (select auth.uid()), 'own_model.gate_overridden', 'own_model_requests', r.id::text,
          jsonb_build_object('reason', v_reason, 'model', r.name || '-v' || r.version, 'gate_before', v_before));
  return r;
end $$;

-- ---------------------------------------------------------------- ask for a new version
create function private.request_own_model_version(p_parent uuid, p_dataset uuid, p_note text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  p public.own_model_requests; d public.datasets; b public.tunable_base_models; v_train int; v_held int; v_id uuid; v_version int;
begin
  select * into p from public.own_model_requests where id = p_parent;
  if not found or not private.has_role(p.org_id, array['owner', 'admin', 'developer']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p.status not in ('live', 'retired') then raise exception 'a new version can be requested for a model that is live or retired (this request is %)', p.status using errcode = 'P0001'; end if;
  if length(p_note) > 1000 then raise exception 'the note can be up to 1,000 characters' using errcode = '22023'; end if;
  if exists (select 1 from public.own_model_requests o where o.org_id = p.org_id and o.name = p.name and o.status in ('requested', 'quoted', 'accepted', 'training', 'delivered')) then
    raise exception 'a newer version of % is already on its way: finish or cancel it first', p.name using errcode = 'P0001';
  end if;
  select * into d from public.datasets where id = p_dataset and project_id = p.project_id and org_id = p.org_id;
  if not found then raise exception 'that dataset is not in this project' using errcode = '22023'; end if;
  if d.purpose <> 'training' then raise exception 'only datasets built as training datasets can be used: build one on the Training data page' using errcode = '22023'; end if;
  select * into b from public.tunable_base_models where id = p.base_model_id and enabled;
  if not found then raise exception 'the base model of this model is not available any more: ask for a new model with another base model' using errcode = '22023'; end if;
  if not exists (select 1 from public.models m where m.owner_org_id is null and m.enabled and m.public_name = p.source_model) then
    raise exception '% is not available any more, so a new version of this model cannot replace it', p.source_model using errcode = '22023';
  end if;
  select count(*) filter (where included and not held_out), count(*) filter (where included and held_out) into v_train, v_held from public.dataset_items where dataset_id = d.id;
  if v_train < b.min_examples then raise exception '% needs at least % training examples; this dataset has %', b.display_name, b.min_examples, v_train using errcode = '22023'; end if;
  if v_train > b.max_examples then raise exception '% takes at most % training examples; this dataset has %. Build a smaller dataset.', b.display_name, b.max_examples, v_train using errcode = '22023'; end if;
  select coalesce(max(o.version), 0) + 1 into v_version from public.own_model_requests o where o.org_id = p.org_id and o.name = p.name;
  insert into public.own_model_requests (org_id, project_id, name, dataset_id, dataset_name, dataset_version, train_examples, held_out_examples, base_model_id, base_model_repo, base_model_label, source_model, goal, note, version, parent_id)
  values (p.org_id, p.project_id, p.name, d.id, d.name, d.version, v_train, v_held, b.id, b.hf_repo, b.display_name, p.source_model, p.goal, nullif(btrim(p_note), ''), v_version, p.id) returning id into v_id;
  update public.datasets set frozen = true where id = d.id and not frozen;
  insert into public.own_model_events (request_id, org_id, from_status, to_status, actor, actor_kind, note)
  values (v_id, p.org_id, null, 'requested', (select auth.uid()), 'customer', 'Version ' || v_version || ' of ' || p.name || ', replacing version ' || p.version);
  return v_id;
end $$;
revoke all on function private.request_own_model_version(uuid, uuid, text) from public, anon;
grant execute on function private.request_own_model_version(uuid, uuid, text) to authenticated;
create function public.request_own_model_version(p_parent uuid, p_dataset uuid, p_note text default null) returns uuid language sql security invoker set search_path = '' as $$ select private.request_own_model_version(p_parent, p_dataset, p_note) $$;
revoke all on function public.request_own_model_version(uuid, uuid, text) from public, anon;
grant execute on function public.request_own_model_version(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------- the versions side by side
-- one entry per version that was ever more than a request: its status, dataset, quality check (also against the previous version), shadow test and rollout
create function private.own_model_versions_calc(p_org uuid, p_name text) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r public.own_model_requests; v_out jsonb := '[]'; v_model text; v_parent text; v_gate jsonb; v_pavg numeric; v_pn bigint; v_sh jsonb; v_ro jsonb; v_live timestamptz;
begin
  for r in select * from public.own_model_requests where org_id = p_org and name = p_name and status not in ('cancelled', 'rejected') order by version loop
    select m.public_name into v_model from public.models m where m.id = r.model_id;
    select m.public_name into v_parent from public.own_model_requests q join public.models m on m.id = q.model_id where q.id = r.parent_id;
    v_gate := case when r.model_id is not null then private.own_model_gate_calc(r.id) end;
    v_pavg := null; v_pn := 0;
    if r.eval_run_id is not null and v_parent is not null then
      select round(avg(e.score), 4), count(e.score) into v_pavg, v_pn from public.eval_results e where e.run_id = r.eval_run_id and e.model = v_parent;
    end if;
    v_sh := case when r.model_id is not null then private.own_model_shadow_calc(r.id) end;
    v_ro := case when r.status = 'live' then private.own_model_rollout_calc(r.id) end;
    select max(ev.created_at) into v_live from public.own_model_events ev where ev.request_id = r.id and ev.to_status = 'live';
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'id', r.id, 'version', r.version, 'status', r.status, 'parent_id', r.parent_id, 'model', v_model, 'parent_model', v_parent, 'dataset_name', r.dataset_name, 'dataset_version', r.dataset_version,
      'train_examples', r.train_examples, 'created_at', r.created_at, 'live_since', v_live,
      'gate_status', v_gate ->> 'status', 'own_avg', v_gate -> 'own_avg', 'source_avg', v_gate -> 'source_avg', 'source_model', r.source_model, 'parent_avg', v_pavg, 'parent_scored', coalesce(v_pn, 0),
      'shadow_judged', coalesce((v_sh ->> 'judged')::int, 0), 'shadow_wins', coalesce((v_sh ->> 'wins')::int, 0), 'shadow_ties', coalesce((v_sh ->> 'ties')::int, 0),
      'rollout_state', v_ro ->> 'state', 'rollout_pct', coalesce((v_ro ->> 'pct')::int, 0)));
  end loop;
  return v_out;
end $$;
revoke all on function private.own_model_versions_calc(uuid, text) from public, anon, authenticated;

create function private.own_model_versions_for_member(p_request uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r public.own_model_requests;
begin
  select * into r from public.own_model_requests where id = p_request;
  if not found or not private.has_role(r.org_id, array['owner', 'admin', 'developer', 'analyst']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return private.own_model_versions_calc(r.org_id, r.name);
end $$;
revoke all on function private.own_model_versions_for_member(uuid) from public, anon;
grant execute on function private.own_model_versions_for_member(uuid) to authenticated;
create function public.own_model_versions(p_request uuid) returns jsonb language sql stable security invoker set search_path = '' as $$ select private.own_model_versions_for_member(p_request) $$;
revoke all on function public.own_model_versions(uuid) from public, anon;
grant execute on function public.own_model_versions(uuid) to authenticated;

create function private.platform_own_model_versions(p_request uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.own_model_requests;
begin
  perform private.platform_guard();
  select * into r from public.own_model_requests where id = p_request;
  if not found then raise exception 'request not found' using errcode = 'P0002'; end if;
  return private.own_model_versions_calc(r.org_id, r.name);
end $$;
revoke all on function private.platform_own_model_versions(uuid) from public, anon;
grant execute on function private.platform_own_model_versions(uuid) to authenticated;
create function public.platform_own_model_versions(p_request uuid) returns jsonb language sql security invoker set search_path = '' as $$ select private.platform_own_model_versions(p_request) $$;
revoke all on function public.platform_own_model_versions(uuid) from public, anon;
grant execute on function public.platform_own_model_versions(uuid) to authenticated;

-- ---------------------------------------------------------------- the operator queue shows the version (two versions of one name would look the same)
create or replace function private.platform_list_own_models(p_status text default null) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.platform_guard();
  if p_status is not null and p_status not in ('requested', 'quoted', 'accepted', 'training', 'delivered', 'live', 'retired', 'rejected', 'failed', 'cancelled') then
    raise exception 'unknown status' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'counts', (select coalesce(jsonb_object_agg(s.status, s.n), '{}') from (select status, count(*) as n from public.own_model_requests group by status) s),
    'requests', (select coalesce(jsonb_agg(x order by x.created_at desc), '[]') from (
      select r.id, r.name, r.version, r.status, r.org_id, o.name as org_name, pr.name as project_name, u.email as customer_email, r.base_model_label, r.source_model, r.goal,
             r.dataset_name, r.dataset_version, r.train_examples, r.held_out_examples, r.train_price_usd, r.created_at, r.updated_at
        from public.own_model_requests r join public.orgs o on o.id = r.org_id join public.projects pr on pr.id = r.project_id left join auth.users u on u.id = r.created_by
       where p_status is null or r.status = p_status order by r.created_at desc limit 200) x));
end $$;
