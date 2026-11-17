-- Module 3.12a: how good each model is at each kind of task. Two kinds of row in one table:
--   GLOBAL rows (org_id null): our baseline, edited by platform admins. They start as PLACEHOLDERS (verified = false) estimated from
--     the model's tier; replace them with measured values when real evaluation data exists.
--   ORG rows: the tenant's own results (evals, monitors, thumbs) for that model and task, written by the score worker (service role).
--     `quality` is the BLEND of the tenant's average and our baseline with the spec formula
--       Q = (n x Q_tenant + k x Q_global) / (n + k), k = 50
--     so a new tenant starts from the baseline and an established tenant's own data takes over (50 samples = half and half).
-- `task` is a use-case label from the classifier (3.11) or `general` (every sample of the model, whatever the task).

create table public.model_task_scores (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid references public.orgs(id) on delete cascade,        -- null = global baseline
  model          text not null check (private.valid_model_name(model)),
  task           text not null check (task in ('general', 'tool_use', 'vision', 'extraction', 'classification', 'code', 'creative', 'qa', 'reasoning', 'rewriting', 'summarization', 'translation', 'other')),
  quality        numeric(5, 4) not null check (quality between 0 and 1),   -- global: the baseline. org: the blend
  tenant_quality numeric(5, 4) check (tenant_quality between 0 and 1),     -- org rows only: the tenant's own average
  samples        int not null default 0 check (samples >= 0),              -- org rows only: how many tenant scores it is built from
  sources        jsonb not null default '{}' check (jsonb_typeof(sources) = 'object' and pg_column_size(sources) <= 1024), -- org rows: {"evals": n, "monitors": n, "feedback": n}
  verified       boolean not null default false,                           -- global rows: false = placeholder estimate
  note           text check (length(note) <= 300),
  updated_by     uuid references auth.users(id) on delete set null,
  updated_at     timestamptz not null default now(),
  unique (org_id, model, task),                                            -- org rows (null org ids never collide here: see the next index)
  check ((org_id is null) = (tenant_quality is null)),                     -- an org row has the tenant's own average, a global row has none
  check (org_id is not null or samples = 0)
);
create unique index model_task_scores_global on public.model_task_scores (model, task) where org_id is null;
create index model_task_scores_org on public.model_task_scores (org_id, model);

-- the spec's blend (k = 50): n tenant samples against the baseline's weight k
create function public.blend_quality(n bigint, q_tenant numeric, q_global numeric, k int default 50) returns numeric
language sql immutable parallel safe set search_path = '' as $$
  select case
    when q_tenant is null or n is null or n <= 0 then q_global
    when q_global is null then q_tenant
    else (n * q_tenant + k * q_global) / (n + k)
  end
$$;
grant execute on function public.blend_quality(bigint, numeric, numeric, int) to authenticated, service_role;

-- ---------------------------------------------------------------- RLS: read-only for tenants; the worker (service role) writes org rows
alter table public.model_task_scores enable row level security; alter table public.model_task_scores force row level security;
revoke all on public.model_task_scores from anon, authenticated;
grant select on public.model_task_scores to authenticated;
create policy model_task_scores_select on public.model_task_scores for select to authenticated
  using (org_id is null or private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));

-- worker only: replace one org's score rows in one call. Rows not in p_rows are removed (their data aged out), so the table
-- always equals what the latest run computed.
create function public.scores_replace_org(p_org uuid, p_rows jsonb) returns int language plpgsql security invoker set search_path = '' as $$
declare n int;
begin
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'rows must be an array' using errcode = '22023'; end if;
  insert into public.model_task_scores (org_id, model, task, quality, tenant_quality, samples, sources, updated_at)
  select p_org, r.model, r.task, r.quality, r.tenant_quality, r.samples, coalesce(r.sources, '{}'::jsonb), now()
    from jsonb_to_recordset(p_rows) as r(model text, task text, quality numeric, tenant_quality numeric, samples int, sources jsonb)
  on conflict (org_id, model, task) do update
    set quality = excluded.quality, tenant_quality = excluded.tenant_quality, samples = excluded.samples, sources = excluded.sources, updated_at = now();
  get diagnostics n = row_count;
  delete from public.model_task_scores s where s.org_id = p_org
    and not exists (select 1 from jsonb_to_recordset(p_rows) as r(model text, task text) where r.model = s.model and r.task = s.task);
  return n;
end $$;
revoke all on function public.scores_replace_org(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.scores_replace_org(uuid, jsonb) to service_role;

-- the scores a tenant should use: its own row where it has one, else our baseline; with where each came from
create function public.model_scores_for(p_org uuid) returns table (model text, task text, quality numeric, tenant_quality numeric, samples int, verified boolean, source text)
language sql stable security invoker set search_path = '' as $$
  select g.model, g.task, coalesce(o.quality, g.quality), o.tenant_quality, coalesce(o.samples, 0), g.verified, case when o.id is not null then 'tenant' else 'baseline' end
    from public.model_task_scores g
    left join public.model_task_scores o on o.org_id = p_org and o.model = g.model and o.task = g.task
   where g.org_id is null
$$;
revoke all on function public.model_scores_for(uuid) from public, anon;
grant execute on function public.model_scores_for(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------- platform admin: the global baseline (like Model prices)
create function private.platform_list_scores() returns table (model text, display_name text, task text, quality numeric, verified boolean, note text, updated_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  return query select s.model, coalesce(m.display_name, s.model), s.task, s.quality, s.verified, s.note, s.updated_at
    from public.model_task_scores s left join public.models m on m.public_name = s.model and m.owner_org_id is null
   where s.org_id is null order by s.verified, s.model, s.task;
end $$;

create function private.platform_set_score(p_model text, p_task text, p_quality numeric, p_verified boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'platform admins only' using errcode = '42501'; end if;
  if p_quality is null or p_quality < 0 or p_quality > 1 then raise exception 'quality is a number between 0 and 1' using errcode = '22023'; end if;
  if not exists (select 1 from public.model_task_scores s where s.org_id is null and s.model = p_model and s.task = p_task) then
    raise exception 'unknown model or task' using errcode = '22023';
  end if;
  update public.model_task_scores set quality = p_quality, verified = coalesce(p_verified, true), note = nullif(btrim(p_note), ''), updated_by = (select auth.uid()), updated_at = now()
   where org_id is null and model = p_model and task = p_task;
  -- every organization's blend moves with the baseline it is blended with
  update public.model_task_scores o set quality = public.blend_quality(o.samples, o.tenant_quality, p_quality), updated_at = now()
   where o.org_id is not null and o.model = p_model and o.task = p_task;
end $$;
revoke all on function private.platform_list_scores(), private.platform_set_score(text, text, numeric, boolean, text) from public, anon;
grant execute on function private.platform_list_scores(), private.platform_set_score(text, text, numeric, boolean, text) to authenticated;
create function public.platform_list_scores() returns table (model text, display_name text, task text, quality numeric, verified boolean, note text, updated_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from private.platform_list_scores() $$;
create function public.platform_set_score(p_model text, p_task text, p_quality numeric, p_verified boolean default true, p_note text default null) returns void
language sql security invoker set search_path = '' as $$ select private.platform_set_score(p_model, p_task, p_quality, p_verified, p_note) $$;
revoke all on function public.platform_list_scores(), public.platform_set_score(text, text, numeric, boolean, text) from public, anon;
grant execute on function public.platform_list_scores(), public.platform_set_score(text, text, numeric, boolean, text) to authenticated;

-- ---------------------------------------------------------------- the placeholder baseline, by model tier (ALL "not verified")
-- Tier is a rough guess from the model's name and size class, NOT a measurement. Easy tasks (classification, extraction, question
-- answering, rewriting, summarization, translation) hurt small models little; hard ones (reasoning, code, tool use, vision) hurt them more.
with tiers(model, tier) as (values
  ('claude-opus-5-5', 1), ('gpt-6.1-sol', 1), ('gpt-6-sol', 1), ('gpt-6-astra', 1), ('o3', 1), ('gemini-2.5-pro', 1), ('kimi-k3.1-pro', 1), ('grok-4.7', 1),
  ('claude-sonnet-5-5', 2), ('gpt-5', 2), ('gpt-5.6-sol', 2), ('gpt-6-luna', 2), ('gpt-6.1-terra', 2), ('gpt-5.6-terra', 2), ('grok-4.6', 2), ('mistral-large-4-latest', 2),
  ('mai-thinking-1', 2), ('gpt-4.1', 2), ('deepseek-reasoner', 2), ('kimi-k2.7-code', 2), ('fw-kimi-k3', 2), ('cohere-command-a', 2), ('llama-4-maverick', 2), ('gpt-chat-latest', 2), ('deepseek-v3.2', 2),
  ('gpt-5-nano', 4), ('fw-glm-5.3-flash', 4)
), tasks(task, hard) as (values
  ('general', 0.5), ('classification', 0), ('extraction', 0), ('qa', 0), ('rewriting', 0), ('summarization', 0), ('translation', 0), ('other', 0.25),
  ('creative', 0.5), ('reasoning', 1), ('code', 1), ('tool_use', 1), ('vision', 1)
)
insert into public.model_task_scores (org_id, model, task, quality, verified, note)
select null, m.public_name, t.task,
       round((case coalesce(ti.tier, 3) when 1 then 0.93 when 2 then 0.88 when 3 then 0.80 else 0.70 end
              - t.hard * (case coalesce(ti.tier, 3) when 1 then 0 when 2 then 0.03 when 3 then 0.08 else 0.16 end)
              - (1 - t.hard) * (case coalesce(ti.tier, 3) when 1 then 0 when 2 then 0 when 3 then 0.02 else 0.06 end))::numeric, 4),
       false, 'Placeholder estimated from the model tier. Replace with a measured value.'
  from public.models m
  cross join tasks t
  left join tiers ti on ti.model = m.public_name
 where m.owner_org_id is null and m.enabled and m.capabilities ->> 'chat' = 'true'
   and (t.task <> 'vision' or m.capabilities ->> 'vision' = 'true')
   and (t.task <> 'tool_use' or m.capabilities ->> 'tools' = 'true');
