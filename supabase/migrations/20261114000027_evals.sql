-- Module 3.9a: evaluations. An eval RUN sends every included item of a (frozen) dataset to each CANDIDATE model through the normal gateway
-- path and has a JUDGE model score the answers against a rubric. This migration holds the tables the worker (3.9b), the judge (3.9c) and
-- the UI (3.9d) share, plus the guards:
--   - creating a run freezes its dataset (so scores stay comparable) and counts the work (progress_total);
--   - a run is written by tenants (status 'queued') and then only by the worker (service role); tenants may only request cancellation;
--   - results are written only by the worker; (run, item, model) is unique so a crashed worker can resume without duplicates;
--   - custom rubrics are reusable per org; a run keeps its own COPY of the rubric text, so editing a rubric never changes old runs.
-- Writers: owners, admins, developers; analysts read (same as datasets).

create table public.eval_rubrics (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.orgs(id) on delete cascade,
  name         text not null check (length(btrim(name)) between 1 and 80),
  instructions text not null check (length(btrim(instructions)) between 10 and 4000),
  created_by   uuid default auth.uid() references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (org_id, name)
);
create index eval_rubrics_org on public.eval_rubrics (org_id);

create table public.eval_runs (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.orgs(id) on delete cascade,
  project_id       uuid not null references public.projects(id) on delete cascade,
  dataset_id       uuid not null references public.datasets(id),  -- a dataset with runs cannot be deleted (its runs go first)
  name             text check (length(name) <= 100),
  candidates       text[] not null check (cardinality(candidates) between 1 and 6),          -- model names the items are sent to
  judge_model      text not null check (private.valid_model_name(judge_model)),
  rubric_kind      text not null check (rubric_kind in ('correctness', 'helpfulness', 'format_match', 'custom')),
  rubric_text      text not null check (length(btrim(rubric_text)) between 10 and 4000),     -- the instructions the judge got (a copy)
  compare_original boolean not null default true,                                            -- also judge each answer against the logged one: win / tie / loss
  max_cost_usd     numeric(12, 4) check (max_cost_usd is null or max_cost_usd > 0),          -- the worker stops when the run has cost this much
  estimate         jsonb not null default '{}' check (jsonb_typeof(estimate) = 'object' and pg_column_size(estimate) <= 16384),
  status           text not null default 'queued' check (status in ('queued', 'running', 'done', 'cancelled', 'failed')),
  cancel_requested boolean not null default false,
  progress_total   int not null default 0 check (progress_total >= 0),                       -- included items x candidates
  progress_done    int not null default 0 check (progress_done >= 0),
  totals           jsonb not null default '{}' check (jsonb_typeof(totals) = 'object' and pg_column_size(totals) <= 16384), -- worker summary (cost, tokens, ...)
  error            text check (length(error) <= 2000),
  created_by       uuid default auth.uid() references auth.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  heartbeat_at     timestamptz                                                                -- set by the worker so a crashed run can be picked up again
);
create index eval_runs_org on public.eval_runs (org_id, created_at desc);
create index eval_runs_dataset on public.eval_runs (dataset_id);
create index eval_runs_queue on public.eval_runs (status, created_at) where status in ('queued', 'running');

create table public.eval_results (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.orgs(id) on delete cascade,
  run_id           uuid not null references public.eval_runs(id) on delete cascade,
  item_id          uuid not null references public.dataset_items(id) on delete cascade,
  model            text not null check (private.valid_model_name(model)),
  answer           text check (length(answer) <= 100000),
  score            numeric(4, 3) check (score between 0 and 1),
  reason           text check (length(reason) <= 4000),
  verdict          text check (verdict in ('win', 'tie', 'loss')),     -- vs the original answer (when compare_original)
  error            text check (length(error) <= 2000),                 -- the candidate call failed
  judge_error      text check (length(judge_error) <= 2000),           -- the judge's reply was unusable twice
  cost_usd         numeric(18, 8) not null default 0 check (cost_usd >= 0),        -- candidate call
  judge_cost_usd   numeric(18, 8) not null default 0 check (judge_cost_usd >= 0),
  prompt_tokens    int not null default 0 check (prompt_tokens >= 0),
  completion_tokens int not null default 0 check (completion_tokens >= 0),
  latency_ms       int check (latency_ms >= 0),
  request_id       text check (length(request_id) <= 64),              -- the logged request of the candidate call
  created_at       timestamptz not null default now(),
  unique (run_id, item_id, model)
);
create index eval_results_run on public.eval_results (run_id);
create index eval_results_org on public.eval_results (org_id);

-- ---------------------------------------------------------------- guards
create function private.evals_guard() returns trigger language plpgsql security definer set search_path = '' as $$
declare ds public.datasets; n int;
begin
  if tg_table_name = 'eval_runs' then
    if tg_op = 'INSERT' then
      select * into ds from public.datasets d where d.id = new.dataset_id;
      if not found or ds.org_id <> new.org_id or ds.project_id <> new.project_id then
        raise exception 'dataset belongs to another organization or project' using errcode = '23514';
      end if;
      if exists (select 1 from unnest(new.candidates) c where not private.valid_model_name(c)) then
        raise exception 'invalid candidate model name' using errcode = '23514';
      end if;
      -- tenants always start a run queued; only the service role (auth.uid() is null) may create it otherwise
      if auth.uid() is not null and (new.status <> 'queued' or new.cancel_requested or new.progress_done <> 0 or new.started_at is not null or new.finished_at is not null) then
        raise exception 'a new run must be queued' using errcode = '23514';
      end if;
      select count(*) into n from public.dataset_items i where i.dataset_id = new.dataset_id and i.included;
      if n = 0 then raise exception 'the dataset has no included items' using errcode = '23514'; end if;
      new.progress_total := n * cardinality(new.candidates);
      update public.datasets set frozen = true where id = new.dataset_id and not frozen; -- the first evaluation freezes the dataset
    else
      if new.org_id <> old.org_id or new.project_id <> old.project_id or new.dataset_id <> old.dataset_id or new.candidates <> old.candidates
         or new.judge_model <> old.judge_model or new.rubric_kind <> old.rubric_kind or new.rubric_text <> old.rubric_text
         or new.compare_original <> old.compare_original or new.estimate <> old.estimate or new.created_at <> old.created_at then
        raise exception 'a run''s setup cannot change' using errcode = '42501';
      end if;
      if old.status in ('done', 'cancelled', 'failed') and (new.status <> old.status or new.progress_done <> old.progress_done) then
        raise exception 'a finished run cannot change' using errcode = '23514';
      end if;
    end if;
  elsif tg_table_name = 'eval_results' then
    if not exists (select 1 from public.eval_runs r where r.id = new.run_id and r.org_id = new.org_id) then
      raise exception 'run belongs to another organization' using errcode = '23514';
    end if;
    if not exists (select 1 from public.eval_runs r join public.dataset_items i on i.dataset_id = r.dataset_id
                   where r.id = new.run_id and i.id = new.item_id) then
      raise exception 'item is not part of the run''s dataset' using errcode = '23514';
    end if;
    if not exists (select 1 from public.eval_runs r where r.id = new.run_id and new.model = any (r.candidates)) then
      raise exception 'model is not a candidate of the run' using errcode = '23514';
    end if;
  else -- eval_rubrics
    new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function private.evals_guard() from public, anon, authenticated;
create trigger eval_runs_guard before insert or update on public.eval_runs for each row execute function private.evals_guard();
create trigger eval_results_guard before insert on public.eval_results for each row execute function private.evals_guard();
create trigger eval_rubrics_guard before update on public.eval_rubrics for each row execute function private.evals_guard();

-- ---------------------------------------------------------------- what a run would have to process (inputs of the cost estimate)
-- Sums over the INCLUDED items only. Invoker: a caller sees only datasets they may read.
create function public.dataset_stats(p_dataset uuid) returns table (items bigint, input_chars bigint, answer_chars bigint, answers bigint, expected_chars bigint, messages bigint)
language sql stable security invoker set search_path = '' as $$
  select count(*), coalesce(sum(length(i.input_messages::text)), 0)::bigint, coalesce(sum(length(coalesce(i.original_answer, ''))), 0)::bigint, count(i.original_answer),
         coalesce(sum(length(coalesce(i.expected_answer, ''))), 0)::bigint, coalesce(sum(jsonb_array_length(i.input_messages)), 0)::bigint
    from public.dataset_items i where i.dataset_id = p_dataset and i.included
$$;
revoke all on function public.dataset_stats(uuid) from public, anon;
grant execute on function public.dataset_stats(uuid) to authenticated;

-- ---------------------------------------------------------------- RLS
alter table public.eval_rubrics enable row level security;  alter table public.eval_rubrics force row level security;
alter table public.eval_runs enable row level security;     alter table public.eval_runs force row level security;
alter table public.eval_results enable row level security;  alter table public.eval_results force row level security;
revoke all on public.eval_rubrics, public.eval_runs, public.eval_results from anon, authenticated;
grant select, insert, update, delete on public.eval_rubrics to authenticated;
grant select, insert, delete on public.eval_runs to authenticated;
grant update (cancel_requested) on public.eval_runs to authenticated;   -- everything else about a run is the worker's
grant select on public.eval_results to authenticated;                    -- results are written by the worker (service role) only

create policy eval_rubrics_select on public.eval_rubrics for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy eval_rubrics_insert on public.eval_rubrics for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy eval_rubrics_update on public.eval_rubrics for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy eval_rubrics_delete on public.eval_rubrics for delete to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer']));

create policy eval_runs_select on public.eval_runs for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy eval_runs_insert on public.eval_runs for insert to authenticated with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy eval_runs_update on public.eval_runs for update to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer'])) with check (private.has_role(org_id, array['owner', 'admin', 'developer']));
create policy eval_runs_delete on public.eval_runs for delete to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer']) and status in ('done', 'cancelled', 'failed'));  -- a live run is cancelled, not deleted

create policy eval_results_select on public.eval_results for select to authenticated using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));

create trigger eval_rubrics_audit after insert or update or delete on public.eval_rubrics for each row execute function private.audit_row();
create trigger eval_runs_audit after insert or update or delete on public.eval_runs for each row execute function private.audit_row();
