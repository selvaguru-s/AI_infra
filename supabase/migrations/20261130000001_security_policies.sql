-- Phase 4 G2: the security policy data model. An organization sets a BASELINE; a project may add its own settings on top.
-- The two are merged by ONE function, so the result is never weaker than the baseline, whatever a project stores:
--   mode       the stricter wins (off < flag < mask < block)
--   threshold  the lower wins (a lower score is enough to act, so it is stricter)
--   fail       closed wins over open
--   stage      in + out = both
--   hold_back  on if either is on
-- Settings that are OFF in an entry are ignored (a project cannot lower the baseline by switching a guardrail off, and an
-- entry that is off does not contribute its threshold, fail or stage).
-- Policy shape (version 1):
--   {"v":1, "guardrails": {"<id>": {"mode":"flag|mask|block|off", "threshold":0.01-0.99, "fail":"open|closed", "stage":"in|out|both"}},
--    "streaming": {"hold_back": true}}
-- No row (or an empty policy) = every guardrail off. Nobody writes the tables directly: owners and admins call the two set_ functions.
-- The gateway reads only the EFFECTIVE policy, embedded in its key lookup (public.effective_security_policy as a computed column of
-- projects), so there is a single merge and it lives here.

-- ---------------------------------------------------------------- the guardrails that exist
-- Each later module adds its id here (new migration, create or replace) before it can be switched on.
create function private.security_guardrail_catalog() returns table (id text, modes text[], stages text[], default_stage text)
language sql immutable set search_path = '' as $$
  select * from (values
    ('injection',    array['off','flag','block'],        array['in'],              'in'),   -- G7  prompt injection and jailbreaks, also in tool results and retrieved text
    ('secrets',      array['off','flag','mask','block'], array['in','out','both'], 'both'), -- G4  keys, tokens, passwords
    ('pii',          array['off','flag','mask','block'], array['in','out','both'], 'both'), -- G4/G9 personal data (rules and the model)
    ('harm',         array['off','flag','block'],        array['in','out','both'], 'both'), -- G10 toxicity and similar
    ('tool_abuse',   array['off','flag','block'],        array['out'],             'out'),  -- G11 dangerous tool calls
    ('prompt_leak',  array['off','flag','block'],        array['out'],             'out'),  -- G11 the system prompt repeated in the answer
    ('exfiltration', array['off','flag','mask','block'], array['out'],             'out')   -- G11 data sent out through links and images
  ) v (id, modes, stages, default_stage)
$$;
revoke all on function private.security_guardrail_catalog() from public, anon;
grant execute on function private.security_guardrail_catalog() to authenticated, service_role;

create function public.security_guardrail_catalog() returns table (id text, modes text[], stages text[], default_stage text)
language sql immutable security invoker set search_path = '' as $$ select * from private.security_guardrail_catalog() $$;
revoke all on function public.security_guardrail_catalog() from public, anon;
grant execute on function public.security_guardrail_catalog() to authenticated;

create function private.security_mode_rank(m text) returns int language sql immutable set search_path = '' as $$
  select case m when 'flag' then 1 when 'mask' then 2 when 'block' then 3 else 0 end
$$;

-- ---------------------------------------------------------------- validation: null = fine, otherwise a sentence for the person
create function private.security_policy_problem(p jsonb) returns text language plpgsql immutable set search_path = '' as $$
declare
  k text; f record; cat record; e jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then return 'The policy must be a JSON object.'; end if;
  if octet_length(p::text) > 4096 then return 'The policy is too large (4 KB at most).'; end if;
  for k in select jsonb_object_keys(p) loop
    if k not in ('v', 'guardrails', 'streaming') then return format('Unknown setting "%s".', left(k, 40)); end if;
  end loop;
  if p ? 'v' and p -> 'v' is distinct from '1'::jsonb then return 'Unsupported policy version.'; end if;
  if p ? 'streaming' then
    if jsonb_typeof(p -> 'streaming') <> 'object' then return 'streaming must be an object.'; end if;
    for k in select jsonb_object_keys(p -> 'streaming') loop
      if k <> 'hold_back' then return format('Unknown streaming setting "%s".', left(k, 40)); end if;
    end loop;
    if p -> 'streaming' ? 'hold_back' and jsonb_typeof(p -> 'streaming' -> 'hold_back') <> 'boolean' then return 'hold_back must be true or false.'; end if;
  end if;
  if p ? 'guardrails' then
    if jsonb_typeof(p -> 'guardrails') <> 'object' then return 'guardrails must be an object.'; end if;
    for k in select jsonb_object_keys(p -> 'guardrails') loop
      select * into cat from private.security_guardrail_catalog() c where c.id = k;
      if not found then return format('Unknown guardrail "%s".', left(k, 40)); end if;
      e := p -> 'guardrails' -> k;
      if jsonb_typeof(e) <> 'object' then return format('%s: the settings must be an object.', k); end if;
      for f in select key, value from jsonb_each(e) loop
        if f.key = 'mode' then
          if jsonb_typeof(f.value) <> 'string' or not ((f.value #>> '{}') = any (cat.modes)) then
            return format('%s: mode must be one of %s.', k, array_to_string(cat.modes, ', ')); end if;
        elsif f.key = 'threshold' then
          if jsonb_typeof(f.value) <> 'number' or (f.value #>> '{}')::numeric not between 0.01 and 0.99 then
            return format('%s: threshold must be a number from 0.01 to 0.99.', k); end if;
        elsif f.key = 'fail' then
          if jsonb_typeof(f.value) <> 'string' or (f.value #>> '{}') not in ('open', 'closed') then
            return format('%s: fail must be "open" or "closed".', k); end if;
        elsif f.key = 'stage' then
          if jsonb_typeof(f.value) <> 'string' or not ((f.value #>> '{}') = any (cat.stages)) then
            return format('%s: stage must be one of %s.', k, array_to_string(cat.stages, ', ')); end if;
        else
          return format('%s: unknown setting "%s".', k, left(f.key, 40));
        end if;
      end loop;
    end loop;
  end if;
  return null;
end $$;
revoke all on function private.security_policy_problem(jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------- the merge (never weaker than the baseline)
-- Returns the compact effective policy: only guardrails that are on, or null when nothing is on.
create function private.merge_security_policy(p_org jsonb, p_project jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  cat record; o jsonb; pr jsonb; mo text; mp text; v_mode text; so text; sp text; v_stage text; v_fail text; v_thr numeric;
  v_guard jsonb := '{}'; v_hold boolean; res jsonb;
begin
  p_org := coalesce(p_org, '{}'); p_project := coalesce(p_project, '{}');
  for cat in select * from private.security_guardrail_catalog() loop
    o := p_org -> 'guardrails' -> cat.id; pr := p_project -> 'guardrails' -> cat.id;
    mo := coalesce(o ->> 'mode', 'off'); mp := coalesce(pr ->> 'mode', 'off');
    v_mode := case when private.security_mode_rank(mo) >= private.security_mode_rank(mp) then mo else mp end;
    continue when v_mode = 'off';
    so := case when mo <> 'off' then coalesce(o ->> 'stage', cat.default_stage) end;     -- only entries that are on count
    sp := case when mp <> 'off' then coalesce(pr ->> 'stage', cat.default_stage) end;
    v_stage := case when so is null then sp when sp is null then so when so = sp then so else 'both' end;
    v_thr := least(case when mo <> 'off' then (o ->> 'threshold')::numeric end, case when mp <> 'off' then (pr ->> 'threshold')::numeric end);   -- least() skips nulls
    v_fail := case when (mo <> 'off' and o ->> 'fail' = 'closed') or (mp <> 'off' and pr ->> 'fail' = 'closed') then 'closed' else 'open' end;
    v_guard := v_guard || jsonb_build_object(cat.id,
      jsonb_build_object('mode', v_mode, 'fail', v_fail, 'stage', v_stage) || case when v_thr is null then '{}'::jsonb else jsonb_build_object('threshold', v_thr) end);
  end loop;
  if v_guard = '{}'::jsonb then return null; end if;
  res := jsonb_build_object('v', 1, 'guardrails', v_guard);
  v_hold := coalesce((p_org -> 'streaming' ->> 'hold_back')::boolean, false) or coalesce((p_project -> 'streaming' ->> 'hold_back')::boolean, false);
  if v_hold then res := res || jsonb_build_object('streaming', jsonb_build_object('hold_back', true)); end if;
  return res;
end $$;
revoke all on function private.merge_security_policy(jsonb, jsonb) from public, anon;
grant execute on function private.merge_security_policy(jsonb, jsonb) to authenticated, service_role;   -- pure; public.effective_security_policy (invoker) calls it
revoke all on function private.security_mode_rank(text) from public, anon;
grant execute on function private.security_mode_rank(text) to authenticated, service_role;

-- ---------------------------------------------------------------- the tables
create table public.org_security_policies (
  org_id     uuid primary key references public.orgs(id) on delete cascade,
  policy     jsonb not null default '{}' check (private.security_policy_problem(policy) is null),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
create table public.project_security_policies (
  project_id uuid primary key references public.projects(id) on delete cascade,
  org_id     uuid not null references public.orgs(id) on delete cascade,
  policy     jsonb not null default '{}' check (private.security_policy_problem(policy) is null),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
create index project_security_policies_org on public.project_security_policies (org_id);

-- ---------------------------------------------------------------- the writes (owner or admin)
create function private.set_org_security_policy(p_org uuid, p_policy jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_problem text;
begin
  if p_org is null or not private.has_role(p_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  v_problem := private.security_policy_problem(p_policy);
  if v_problem is not null then raise exception '%', v_problem using errcode = '22023'; end if;
  insert into public.org_security_policies as t (org_id, policy, updated_by, updated_at) values (p_org, p_policy, auth.uid(), now())
  on conflict (org_id) do update set policy = excluded.policy, updated_by = excluded.updated_by, updated_at = now();
end $$;
revoke all on function private.set_org_security_policy(uuid, jsonb) from public, anon;
grant execute on function private.set_org_security_policy(uuid, jsonb) to authenticated;
create function public.set_org_security_policy(p_org uuid, p_policy jsonb) returns void
language sql security invoker set search_path = '' as $$ select private.set_org_security_policy(p_org, p_policy) $$;
revoke all on function public.set_org_security_policy(uuid, jsonb) from public, anon;
grant execute on function public.set_org_security_policy(uuid, jsonb) to authenticated;

create function private.set_project_security_policy(p_project uuid, p_policy jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid; v_problem text;
begin
  select org_id into v_org from public.projects where id = p_project;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;   -- same answer for "no such project" and "not yours"
  v_problem := private.security_policy_problem(p_policy);
  if v_problem is not null then raise exception '%', v_problem using errcode = '22023'; end if;
  insert into public.project_security_policies as t (project_id, org_id, policy, updated_by, updated_at) values (p_project, v_org, p_policy, auth.uid(), now())
  on conflict (project_id) do update set policy = excluded.policy, updated_by = excluded.updated_by, updated_at = now();
end $$;
revoke all on function private.set_project_security_policy(uuid, jsonb) from public, anon;
grant execute on function private.set_project_security_policy(uuid, jsonb) to authenticated;
create function public.set_project_security_policy(p_project uuid, p_policy jsonb) returns void
language sql security invoker set search_path = '' as $$ select private.set_project_security_policy(p_project, p_policy) $$;
revoke all on function public.set_project_security_policy(uuid, jsonb) from public, anon;
grant execute on function public.set_project_security_policy(uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------- the effective policy, read as a column of projects
-- select=effective_security_policy on projects (PostgREST computed column). The gateway reads it with the key; the dashboard reads it
-- as the signed-in user (RLS decides what the user may see). Null = nothing is on.
create function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select private.merge_security_policy(
    (select o.policy from public.org_security_policies o where o.org_id = p.org_id),
    (select s.policy from public.project_security_policies s where s.project_id = p.id))
$$;
revoke all on function public.effective_security_policy(public.projects) from public, anon;
grant execute on function public.effective_security_policy(public.projects) to authenticated, service_role;

-- ---------------------------------------------------------------- RLS: read only; every write goes through the functions
alter table public.org_security_policies enable row level security;     alter table public.org_security_policies force row level security;
alter table public.project_security_policies enable row level security; alter table public.project_security_policies force row level security;
revoke all on public.org_security_policies, public.project_security_policies from anon, authenticated;
grant select on public.org_security_policies, public.project_security_policies to authenticated;
create policy org_security_policies_select on public.org_security_policies for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create policy project_security_policies_select on public.project_security_policies for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));

create trigger org_security_policies_audit after insert or update or delete on public.org_security_policies
  for each row execute function private.audit_row();
create trigger project_security_policies_audit after insert or update or delete on public.project_security_policies
  for each row execute function private.audit_row();
